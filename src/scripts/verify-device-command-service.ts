import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import {
  DeviceCommandError,
} from "../application/devices/device-command-errors.js";

import {
  DeviceCommandService,
} from "../application/devices/device-command-service.js";

import type {
  ApplyDeviceCommandResultInput,
  CreatePendingDeviceCommandInput,
  CreatePendingDeviceCommandResult,
  DeviceCommandRecord,
  DeviceCommandRepository,
} from "../application/ports/device-command-repository.js";

import type {
  DeviceCommandPublisher,
  PublishDeviceCommandInput,
} from "../application/ports/device-command-publisher.js";

const HOME_ID = "10000000-0000-4000-8000-000000000001";
const DEVICE_ID = "20000000-0000-4000-8000-000000000002";
const USER_ID = "30000000-0000-4000-8000-000000000003";


class InMemoryDeviceCommandRepository
implements DeviceCommandRepository {
  readonly records = new Map<string, DeviceCommandRecord>();
  readonly idempotency = new Map<string, string>();
  readonly receivedResults: ApplyDeviceCommandResultInput[] = [];

  async createPending(
    input: CreatePendingDeviceCommandInput,
  ): Promise<CreatePendingDeviceCommandResult> {
    const idempotencyLookup = input.idempotencyKey
      ? `${input.homeId}:${input.idempotencyKey}`
      : undefined;

    if (idempotencyLookup) {
      const existingId = this.idempotency.get(idempotencyLookup);

      if (existingId) {
        const existing = this.records.get(existingId);

        assert.ok(existing);

        if (
          existing.deviceId !== input.deviceId ||
          existing.capabilityCode !== input.capabilityCode ||
          existing.desiredValue !== input.desiredValue
        ) {
          throw new DeviceCommandError(
            "Idempotency conflict.",
            "IDEMPOTENCY_CONFLICT",
          );
        }

        return {
          command: existing,
          created: false,
        };
      }
    }

    const command: DeviceCommandRecord = {
      id: input.commandId,
      homeId: input.homeId,
      deviceId: input.deviceId,
      commandType: input.commandType,
      capabilityCode: input.capabilityCode,
      reportedCapabilityCode: input.reportedCapabilityCode,
      desiredValue: input.desiredValue,
      status: "PENDING",
      createdAt: new Date("2026-12-09T00:00:00.000Z").toISOString(),
      sentAt: null,
      completedAt: null,
      errorCode: null,
      errorMessage: null,
    };

    this.records.set(command.id, command);

    if (idempotencyLookup) {
      this.idempotency.set(idempotencyLookup, command.id);
    }

    return {
      command,
      created: true,
    };
  }

  async markSent(
    _homeId: string,
    commandId: string,
    sentAt: Date,
  ): Promise<void> {
    const command = this.records.get(commandId);
    assert.ok(command);

    command.status = "SENT";
    command.sentAt = sentAt.toISOString();
  }

  async markPublishFailed(
    _homeId: string,
    commandId: string,
    errorCode: string,
    errorMessage: string,
    completedAt: Date,
  ): Promise<void> {
    const command = this.records.get(commandId);
    assert.ok(command);

    command.status = "FAILED";
    command.errorCode = errorCode;
    command.errorMessage = errorMessage;
    command.completedAt = completedAt.toISOString();
  }

  async findById(
    homeId: string,
    commandId: string,
  ): Promise<DeviceCommandRecord | null> {
    const command = this.records.get(commandId);

    return command?.homeId === homeId ? command : null;
  }

  async applyResult(
    input: ApplyDeviceCommandResultInput,
  ): Promise<boolean> {
    this.receivedResults.push(input);
    return true;
  }
}

class InMemoryDeviceCommandPublisher implements DeviceCommandPublisher {
  readonly published: PublishDeviceCommandInput[] = [];
  failNext = false;

  async publish(input: PublishDeviceCommandInput): Promise<void> {
    if (this.failNext) {
      this.failNext = false;
      throw new Error("Simulated MQTT publication failure.");
    }

    this.published.push(input);
  }
}

async function expectCommandError(
  operation: () => Promise<unknown>,
  expectedCode: DeviceCommandError["code"],
): Promise<void> {
  await assert.rejects(operation, (error: unknown) => {
    assert.ok(error instanceof DeviceCommandError);
    assert.equal(error.code, expectedCode);
    return true;
  });
}

async function main(): Promise<void> {
  const repository = new InMemoryDeviceCommandRepository();
  const publisher = new InMemoryDeviceCommandPublisher();

  const service = new DeviceCommandService(
    repository,
    publisher,
    {
      now: () => new Date("2026-12-09T00:00:10.000Z"),
      createId: randomUUID,
    },
  );

  // 1. Set target temperature.
  const temperature = await service.request({
    homeId: HOME_ID,
    deviceId: DEVICE_ID,
    requestedByUserId: USER_ID,
    commandType: "SET_TARGET_TEMPERATURE",
    value: 23.5,
    idempotencyKey: "temperature-001",
  });

  assert.equal(temperature.status, "SENT");
  assert.equal(temperature.capabilityCode, "TARGET_TEMPERATURE");
  assert.equal(temperature.reportedCapabilityCode, "TARGET_TEMPERATURE");
  assert.equal(temperature.desiredValue, 23.5);
  assert.equal(publisher.published[0]?.commandType, "SET_TARGET_TEMPERATURE");
  assert.equal(publisher.published[0]?.value, 23.5);

  // 2. Change thermostat mode.
  const mode = await service.request({
    homeId: HOME_ID,
    deviceId: DEVICE_ID,
    requestedByUserId: USER_ID,
    commandType: "SET_THERMOSTAT_MODE",
    value: "MANUAL",
  });

  assert.equal(mode.capabilityCode, "THERMOSTAT_MODE");
  assert.equal(mode.reportedCapabilityCode, "THERMOSTAT_MODE");
  assert.equal(mode.desiredValue, "MANUAL");

  // 3. Operate the relay: control and reported capabilities differ.
  const relay = await service.request({
    homeId: HOME_ID,
    deviceId: DEVICE_ID,
    requestedByUserId: USER_ID,
    commandType: "SET_RELAY",
    value: true,
  });

  assert.equal(relay.capabilityCode, "RELAY_CONTROL");
  assert.equal(relay.reportedCapabilityCode, "RELAY_OUTPUT");
  assert.equal(relay.desiredValue, true);

  // 4. An idempotent retry must not publish a second MQTT message.
  const publishedBeforeRetry = publisher.published.length;

  const retry = await service.request({
    homeId: HOME_ID,
    deviceId: DEVICE_ID,
    requestedByUserId: USER_ID,
    commandType: "SET_TARGET_TEMPERATURE",
    value: 23.5,
    idempotencyKey: "temperature-001",
  });

  assert.equal(retry.id, temperature.id);
  assert.equal(publisher.published.length, publishedBeforeRetry);

  // 5. A reused idempotency key with a different value is rejected.
  await expectCommandError(
    () => service.request({
      homeId: HOME_ID,
      deviceId: DEVICE_ID,
      requestedByUserId: USER_ID,
      commandType: "SET_TARGET_TEMPERATURE",
      value: 24,
      idempotencyKey: "temperature-001",
    }),
    "IDEMPOTENCY_CONFLICT",
  );

  // 6. Values outside the simulator's accepted range are rejected.
  const recordsBeforeInvalid = repository.records.size;
  const publicationsBeforeInvalid = publisher.published.length;

  await expectCommandError(
    () => service.request({
      homeId: HOME_ID,
      deviceId: DEVICE_ID,
      requestedByUserId: USER_ID,
      commandType: "SET_TARGET_TEMPERATURE",
      value: 124.1,
    }),
    "INVALID_COMMAND",
  );

  assert.equal(repository.records.size, recordsBeforeInvalid);
  assert.equal(publisher.published.length, publicationsBeforeInvalid);

  // 7. Relay commands require a real boolean.
  await expectCommandError(
    () => service.request({
      homeId: HOME_ID,
      deviceId: DEVICE_ID,
      requestedByUserId: USER_ID,
      commandType: "SET_RELAY",
      value: "true",
    }),
    "INVALID_COMMAND",
  );

  // 8. Unsupported commands are rejected.
  await expectCommandError(
    () => service.request({
      homeId: HOME_ID,
      deviceId: DEVICE_ID,
      requestedByUserId: USER_ID,
      commandType: "UNSUPPORTED_COMMAND",
      value: false,
    }),
    "INVALID_COMMAND",
  );

  // 9. A broker publication failure is persisted as FAILED.
  publisher.failNext = true;

  const failed = await service.request({
    homeId: HOME_ID,
    deviceId: DEVICE_ID,
    requestedByUserId: USER_ID,
    commandType: "SET_TARGET_TEMPERATURE",
    value: 21,
  });

  assert.equal(failed.status, "FAILED");
  assert.equal(failed.errorCode, "MQTT_PUBLISH_FAILED");
  assert.ok(failed.completedAt);

  // 10. Invalid identifiers do not reach the repository.
  assert.equal(await service.find("invalid-home", temperature.id), null);

  // 11. Device result handling delegates to the repository.
  const handled = await service.handleResult({
    commandId: temperature.id,
    deviceId: DEVICE_ID,
    status: "ACKNOWLEDGED",
    capabilityCode: "TARGET_TEMPERATURE",
    reportedValue: 23.5,
    errorCode: null,
    completedAt: new Date("2026-12-09T00:00:20.000Z"),
  });

  assert.equal(handled, true);
  assert.equal(repository.receivedResults.length, 1);

  console.info("Device Command Service Verification");
  console.info("------------------------------------");
  console.info("OK: temperatura objetivo y mapeo de capacidad");
  console.info("OK: cambio de modo");
  console.info("OK: relé con capacidad de control/reporte separadas");
  console.info("OK: reintento idempotente sin republicación");
  console.info("OK: conflicto de clave idempotente");
  console.info("OK: límites y tipos de valores");
  console.info("OK: rechazo de comandos no soportados");
  console.info("OK: error de publicación MQTT");
  console.info("OK: validación de identificadores");
  console.info("OK: recepción del resultado del dispositivo");
  console.info(`Publicaciones MQTT simuladas: ${publisher.published.length}`);
  console.info(`Comandos almacenados en memoria: ${repository.records.size}`);
}

main().catch((error: unknown) => {
  console.error("Device command service verification failed:", error);
  process.exitCode = 1;
});
