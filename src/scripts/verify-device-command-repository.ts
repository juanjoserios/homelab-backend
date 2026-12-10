import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import { env } from "../config/env.js";
import { pool } from "../database/client.js";

import {
  DeviceCommandError,
} from "../application/devices/device-command-errors.js";

import {
  PostgresDeviceCommandRepository,
} from "../infrastructure/database/postgres-device-command-repository.js";

import type {
  CreatePendingDeviceCommandInput,
} from "../application/ports/device-command-repository.js";

const homeId = randomUUID();
const userId = randomUUID();
const spaceId = randomUUID();
const deviceId = randomUUID();

const targetCapabilityId = randomUUID();
const modeCapabilityId = randomUUID();
const relayControlCapabilityId = randomUUID();
const relayOutputCapabilityId = randomUUID();

let fixtureCreated = false;

const repository = new PostgresDeviceCommandRepository();

const makeInput = (
  overrides: Partial<CreatePendingDeviceCommandInput> = {},
): CreatePendingDeviceCommandInput => ({
  commandId: randomUUID(),
  homeId,
  deviceId,
  requestedByUserId: userId,
  commandType: "SET_TARGET_TEMPERATURE",
  capabilityCode: "TARGET_TEMPERATURE",
  reportedCapabilityCode: "TARGET_TEMPERATURE",
  desiredValue: 24,
  ...overrides,
});

const expectCommandError = async (
  operation: () => Promise<unknown>,
  expectedCode: DeviceCommandError["code"],
): Promise<void> => {
  await assert.rejects(
    operation,
    (error: unknown) =>
      error instanceof DeviceCommandError &&
      error.code === expectedCode,
  );
};

const getCommand = async (
  commandId: string,
): Promise<{
  status: string;
  error_code: string | null;
  desired_value: unknown;
} | undefined> => {
  const result = await pool.query<{
    status: string;
    error_code: string | null;
    desired_value: unknown;
  }>(
    `SELECT status, error_code, desired_value
     FROM commands
     WHERE home_id = $1 AND id = $2`,
    [homeId, commandId],
  );

  return result.rows[0];
};

const getState = async (
  capabilityId: string,
): Promise<{
  desired_value: unknown;
  reported_value: unknown;
} | undefined> => {
  const result = await pool.query<{
    desired_value: unknown;
    reported_value: unknown;
  }>(
    `SELECT desired_value, reported_value
     FROM device_capability_states
     WHERE home_id = $1 AND capability_id = $2`,
    [homeId, capabilityId],
  );

  return result.rows[0];
};

const getEvents = async (
  commandId: string,
): Promise<Array<{ sequence: number; status: string }>> => {
  const result = await pool.query<{
    sequence: number;
    status: string;
  }>(
    `SELECT sequence, status
     FROM command_events
     WHERE home_id = $1 AND command_id = $2
     ORDER BY sequence`,
    [homeId, commandId],
  );

  return result.rows;
};

const countCommands = async (): Promise<number> => {
  const result = await pool.query<{ count: string }>(
    `SELECT COUNT(*)::text AS count
     FROM commands
     WHERE home_id = $1`,
    [homeId],
  );

  return Number(result.rows[0]?.count ?? "0");
};

const setThermostatMode = async (
  mode: "AUTO" | "MANUAL",
): Promise<void> => {
  await pool.query(
    `UPDATE device_capability_states
     SET reported_value = $3::jsonb,
         reported_at = now(),
         updated_at = now()
     WHERE home_id = $1 AND capability_id = $2`,
    [
      homeId,
      modeCapabilityId,
      JSON.stringify(mode),
    ],
  );
};

const createFixtures = async (): Promise<void> => {
  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    const catalog = await client.query<{
      code: string;
      data_type: string;
      is_controllable: boolean;
    }>(
      `SELECT code, data_type, is_controllable
       FROM capability_types
       WHERE code = ANY($1::varchar[])`,
      [[
        "TARGET_TEMPERATURE",
        "THERMOSTAT_MODE",
        "RELAY_CONTROL",
        "RELAY_OUTPUT",
      ]],
    );

    const catalogMap = new Map(
      catalog.rows.map((row) => [row.code, row]),
    );

    const expectedCatalog = [
      ["TARGET_TEMPERATURE", "NUMBER", true],
      ["THERMOSTAT_MODE", "STRING", true],
      ["RELAY_CONTROL", "BOOLEAN", true],
      ["RELAY_OUTPUT", "BOOLEAN", false],
    ] as const;

    for (const [code, dataType, controllable] of expectedCatalog) {
      const capability = catalogMap.get(code);

      assert.ok(
        capability,
        `Capability type ${code} is missing from the test catalog.`,
      );

      assert.equal(capability.data_type, dataType);
      assert.equal(capability.is_controllable, controllable);
    }

    await client.query(
      `INSERT INTO users
         (id, email, password_hash, display_name)
       VALUES ($1, $2, $3, $4)`,
      [
        userId,
        `device-command-${userId}@homelab.test`,
        "test-only-not-a-real-password-hash",
        "Device Command Verification",
      ],
    );

    await client.query(
      `INSERT INTO homes (id, name, timezone)
       VALUES ($1, $2, $3)`,
      [
        homeId,
        `Device Command Test ${homeId.slice(0, 8)}`,
        "America/Argentina/Cordoba",
      ],
    );

    await client.query(
      `INSERT INTO home_memberships
         (home_id, user_id, role, status)
       VALUES ($1, $2, 'OWNER', 'ACTIVE')`,
      [homeId, userId],
    );

    await client.query(
      `INSERT INTO spaces (id, home_id, name)
       VALUES ($1, $2, $3)`,
      [spaceId, homeId, "Command Laboratory"],
    );

    await client.query(
      `INSERT INTO devices
         (id, home_id, current_space_id, device_key, name,
          status, telemetry_source, last_seen_at)
       VALUES ($1, $2, $3, $4, $5, 'ONLINE', 'SIMULATED', now())`,
      [
        deviceId,
        homeId,
        spaceId,
        `COMMAND-${deviceId}`,
        "Device Command Test Device",
      ],
    );

    await client.query(
      `INSERT INTO device_capabilities
         (id, home_id, device_id, capability_type_code, instance_key)
       VALUES
         ($1, $2, $3, 'TARGET_TEMPERATURE', 'default'),
         ($4, $2, $3, 'THERMOSTAT_MODE', 'default'),
         ($5, $2, $3, 'RELAY_CONTROL', 'default'),
         ($6, $2, $3, 'RELAY_OUTPUT', 'default')`,
      [
        targetCapabilityId,
        homeId,
        deviceId,
        modeCapabilityId,
        relayControlCapabilityId,
        relayOutputCapabilityId,
      ],
    );

    await client.query(
      `INSERT INTO device_capability_states
         (capability_id, home_id, reported_value, reported_at)
       VALUES ($1, $2, '"AUTO"'::jsonb, now())`,
      [modeCapabilityId, homeId],
    );

    await client.query("COMMIT");
    fixtureCreated = true;

    console.log("[PASS] Temporary user, home, membership, and device created.");
    console.log("[PASS] Capability catalog contains the expected definitions.");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
};

const cleanup = async (): Promise<void> => {
  if (!fixtureCreated) {
    return;
  }

  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    await client.query(
      "DELETE FROM command_events WHERE home_id = $1",
      [homeId],
    );

    await client.query(
      "DELETE FROM commands WHERE home_id = $1",
      [homeId],
    );

    await client.query(
      "DELETE FROM device_capability_states WHERE home_id = $1",
      [homeId],
    );

    await client.query(
      "DELETE FROM device_capabilities WHERE home_id = $1",
      [homeId],
    );

    await client.query(
      "DELETE FROM devices WHERE home_id = $1",
      [homeId],
    );

    await client.query(
      "DELETE FROM spaces WHERE home_id = $1",
      [homeId],
    );

    await client.query(
      "DELETE FROM home_memberships WHERE home_id = $1",
      [homeId],
    );

    await client.query(
      "DELETE FROM homes WHERE id = $1",
      [homeId],
    );

    await client.query(
      "DELETE FROM users WHERE id = $1",
      [userId],
    );

    await client.query("COMMIT");
    console.log("[CLEANUP] Temporary command fixtures removed.");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
};

const run = async (): Promise<void> => {
  if (
    env.NODE_ENV !== "test" ||
    env.DATABASE_NAME !== "homelab_test"
  ) {
    throw new Error(
      `Unsafe test environment: NODE_ENV=${env.NODE_ENV}, ` +
      `DATABASE_NAME=${env.DATABASE_NAME}. ` +
      "Only NODE_ENV=test and DATABASE_NAME=homelab_test are allowed.",
    );
  }

  console.log("===== DEVICE COMMAND REPOSITORY VERIFICATION =====");
  console.log(`Database: ${env.DATABASE_NAME}`);

  try {
    await createFixtures();

    // 1. Create a pending temperature command.
    const temperatureInput = makeInput({
      desiredValue: 24.5,
    });

    const temperature = await repository.createPending(
      temperatureInput,
    );

    assert.equal(temperature.created, true);
    assert.equal(temperature.command.status, "PENDING");
    assert.equal(temperature.command.desiredValue, 24.5);

    const temperatureState = await getState(targetCapabilityId);

    assert.ok(temperatureState);
    assert.equal(temperatureState.desired_value, 24.5);
    assert.equal(temperatureState.reported_value, null);

    assert.deepEqual(
      await getEvents(temperatureInput.commandId),
      [{ sequence: 1, status: "PENDING" }],
    );

    console.log("[PASS] PENDING command and desired state persisted atomically.");

    // 2. A second active command for the same device must be rejected.
    await expectCommandError(
      () => repository.createPending(
        makeInput({
          commandType: "SET_THERMOSTAT_MODE",
          capabilityCode: "THERMOSTAT_MODE",
          reportedCapabilityCode: "THERMOSTAT_MODE",
          desiredValue: "MANUAL",
        }),
      ),
      "COMMAND_IN_PROGRESS",
    );

    console.log("[PASS] Concurrent command rejected while another is pending.");

    // 3. A result from another device must not complete this command.
    const wrongDeviceResult = await repository.applyResult({
      commandId: temperatureInput.commandId,
      deviceId: randomUUID(),
      status: "ACKNOWLEDGED",
      capabilityCode: "TARGET_TEMPERATURE",
      reportedValue: 24.5,
      errorCode: null,
      completedAt: new Date(),
    });

    assert.equal(wrongDeviceResult, false);

    // 4. ACK arriving before markSent is handled as SENT -> ACKNOWLEDGED.
    const temperatureResult = {
      commandId: temperatureInput.commandId,
      deviceId,
      status: "ACKNOWLEDGED" as const,
      capabilityCode: "TARGET_TEMPERATURE",
      reportedValue: 24.5,
      errorCode: null,
      completedAt: new Date(),
    };

    assert.equal(
      await repository.applyResult(temperatureResult),
      true,
    );

    assert.deepEqual(
      await getEvents(temperatureInput.commandId),
      [
        { sequence: 1, status: "PENDING" },
        { sequence: 2, status: "SENT" },
        { sequence: 3, status: "ACKNOWLEDGED" },
      ],
    );

    const acknowledgedTemperature = await getCommand(
      temperatureInput.commandId,
    );

    assert.equal(acknowledgedTemperature?.status, "ACKNOWLEDGED");

    const reportedTemperatureState = await getState(targetCapabilityId);

    assert.ok(reportedTemperatureState);
    assert.equal(reportedTemperatureState.desired_value, 24.5);
    assert.equal(reportedTemperatureState.reported_value, 24.5);

    console.log("[PASS] Early device ACK records SENT and ACKNOWLEDGED.");
    console.log("[PASS] Temperature desired and reported values are preserved.");

    // 5. Duplicate results must not create additional events.
    assert.equal(
      await repository.applyResult(temperatureResult),
      false,
    );

    assert.equal(
      (await getEvents(temperatureInput.commandId)).length,
      3,
    );

    console.log("[PASS] Duplicate ACK ignored.");

    // 6. Normal PENDING -> SENT -> ACKNOWLEDGED path.
    const idempotencyKey = `repository-test-${randomUUID()}`;

    const idempotentInput = makeInput({
      desiredValue: 25,
      idempotencyKey,
    });

    const idempotentCommand = await repository.createPending(
      idempotentInput,
    );

    assert.equal(idempotentCommand.created, true);

    await repository.markSent(
      homeId,
      idempotentInput.commandId,
      new Date(),
    );

    assert.equal(
      (await getCommand(idempotentInput.commandId))?.status,
      "SENT",
    );

    assert.equal(
      await repository.applyResult({
        commandId: idempotentInput.commandId,
        deviceId,
        status: "ACKNOWLEDGED",
        capabilityCode: "TARGET_TEMPERATURE",
        reportedValue: 25,
        errorCode: null,
        completedAt: new Date(),
      }),
      true,
    );

    const countBeforeRetry = await countCommands();

    const retry = await repository.createPending({
      ...idempotentInput,
      commandId: randomUUID(),
    });

    assert.equal(retry.created, false);
    assert.equal(retry.command.id, idempotentInput.commandId);
    assert.equal(await countCommands(), countBeforeRetry);

    console.log("[PASS] Idempotent retry returns the existing command.");

    await expectCommandError(
      () => repository.createPending({
        ...idempotentInput,
        commandId: randomUUID(),
        desiredValue: 26,
      }),
      "IDEMPOTENCY_CONFLICT",
    );

    console.log("[PASS] Reusing an idempotency key with another value is rejected.");

    // 7. Manual relay control is permitted only in MANUAL mode.
    await setThermostatMode("MANUAL");

    const relayInput = makeInput({
      commandType: "SET_RELAY",
      capabilityCode: "RELAY_CONTROL",
      reportedCapabilityCode: "RELAY_OUTPUT",
      desiredValue: true,
    });

    const relay = await repository.createPending(relayInput);

    assert.equal(relay.created, true);
    assert.equal(relay.command.capabilityCode, "RELAY_CONTROL");
    assert.equal(relay.command.reportedCapabilityCode, "RELAY_OUTPUT");

    await repository.markSent(
      homeId,
      relayInput.commandId,
      new Date(),
    );

    assert.equal(
      await repository.applyResult({
        commandId: relayInput.commandId,
        deviceId,
        status: "ACKNOWLEDGED",
        capabilityCode: "RELAY_OUTPUT",
        reportedValue: true,
        errorCode: null,
        completedAt: new Date(),
      }),
      true,
    );

    const relayControlState = await getState(relayControlCapabilityId);
    const relayOutputState = await getState(relayOutputCapabilityId);

    assert.ok(relayControlState);
    assert.ok(relayOutputState);

    assert.equal(relayControlState.desired_value, true);
    assert.equal(relayControlState.reported_value, null);
    assert.equal(relayOutputState.desired_value, null);
    assert.equal(relayOutputState.reported_value, true);

    console.log("[PASS] RELAY_CONTROL and RELAY_OUTPUT states remain separate.");

    // 8. Relay is rejected in AUTO mode.
    await setThermostatMode("AUTO");

    await expectCommandError(
      () => repository.createPending(
        makeInput({
          commandType: "SET_RELAY",
          capabilityCode: "RELAY_CONTROL",
          reportedCapabilityCode: "RELAY_OUTPUT",
          desiredValue: false,
        }),
      ),
      "INVALID_OPERATING_MODE",
    );

    // 9. Temperature setpoint is rejected in MANUAL mode.
    await setThermostatMode("MANUAL");

    await expectCommandError(
      () => repository.createPending(
        makeInput({
          desiredValue: 22,
        }),
      ),
      "INVALID_OPERATING_MODE",
    );

    console.log("[PASS] Command permissions enforced against reported mode.");

    // 10. Inconsistent ACK value must become FAILED.
    await setThermostatMode("AUTO");

    const mismatchInput = makeInput({
      desiredValue: 22.5,
    });

    await repository.createPending(mismatchInput);

    assert.equal(
      await repository.applyResult({
        commandId: mismatchInput.commandId,
        deviceId,
        status: "ACKNOWLEDGED",
        capabilityCode: "TARGET_TEMPERATURE",
        reportedValue: 22.4,
        errorCode: null,
        completedAt: new Date(),
      }),
      true,
    );

    const mismatchedCommand = await getCommand(
      mismatchInput.commandId,
    );

    assert.equal(mismatchedCommand?.status, "FAILED");
    assert.equal(
      mismatchedCommand?.error_code,
      "REPORTED_VALUE_MISMATCH",
    );

    const mismatchState = await getState(targetCapabilityId);

    assert.ok(mismatchState);
    assert.equal(mismatchState.desired_value, 22.5);
    assert.equal(mismatchState.reported_value, 25);

    console.log("[PASS] Inconsistent ACK rejected without changing reported state.");

    // 11. Publication failure persists FAILED and its event.
    const publishFailureInput = makeInput({
      desiredValue: 23,
    });

    await repository.createPending(publishFailureInput);

    await repository.markPublishFailed(
      homeId,
      publishFailureInput.commandId,
      "MQTT_PUBLISH_FAILED",
      "Simulated publication failure.",
      new Date(),
    );

    const publishFailure = await getCommand(
      publishFailureInput.commandId,
    );

    assert.equal(publishFailure?.status, "FAILED");
    assert.equal(
      publishFailure?.error_code,
      "MQTT_PUBLISH_FAILED",
    );

    assert.deepEqual(
      await getEvents(publishFailureInput.commandId),
      [
        { sequence: 1, status: "PENDING" },
        { sequence: 2, status: "FAILED" },
      ],
    );

    console.log("[PASS] MQTT publication failure is persisted.");

    // 12. Stale telemetry prevents command creation.
    await pool.query(
      `UPDATE devices
       SET status = 'ONLINE',
           last_seen_at = now() - interval '60 seconds'
       WHERE id = $1`,
      [deviceId],
    );

    await expectCommandError(
      () => repository.createPending(
        makeInput({
          desiredValue: 23.5,
        }),
      ),
      "DEVICE_OFFLINE",
    );

    console.log("[PASS] Stale device telemetry prevents commands.");

    console.log("===== ALL DEVICE COMMAND REPOSITORY CHECKS PASSED =====");
    console.log(`Commands created: ${await countCommands()}`);
  } finally {
    await cleanup();
    await pool.end();
  }
};

run().catch((error: unknown) => {
  console.error("Device command repository verification failed:", error);
  process.exitCode = 1;
});
