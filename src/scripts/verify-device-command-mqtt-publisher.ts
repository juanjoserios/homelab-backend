import assert from "node:assert/strict";
import type { MqttClient } from "mqtt";

import {
  DeviceCommandMqttPublisher,
} from "../infrastructure/messaging/device-command-mqtt-publisher.js";

import type {
  PublishDeviceCommandInput,
} from "../application/ports/device-command-publisher.js";

const DEVICE_ID = "20000000-0000-4000-8000-000000000002";

const COMMAND_IDS = {
  temperature: "40000000-0000-4000-8000-000000000004",
  mode: "40000000-0000-4000-8000-000000000005",
  relay: "40000000-0000-4000-8000-000000000006",
};

interface PublishedMessage {
  topic: string;
  payload: string;
  options: {
    qos: number;
    retain: boolean;
  };
}

async function expectError(
  operation: () => Promise<unknown>,
  expectedMessage: string,
): Promise<void> {
  await assert.rejects(
    operation,
    (error: unknown) =>
      error instanceof Error &&
      error.message.includes(expectedMessage),
  );
}

async function main(): Promise<void> {
  let connected = true;
  let publicationError: Error | undefined;

  const published: PublishedMessage[] = [];

  const fakeClient = {
    get connected() {
      return connected;
    },

    publishAsync: async (
      topic: string,
      payload: string,
      options: {
        qos: number;
        retain: boolean;
      },
    ) => {
      if (publicationError) {
        throw publicationError;
      }

      published.push({
        topic,
        payload,
        options,
      });

      return {} as never;
    },
  } as unknown as MqttClient;

  const publisher = new DeviceCommandMqttPublisher(fakeClient);

  const commands: PublishDeviceCommandInput[] = [
    {
      deviceId: DEVICE_ID,
      commandId: COMMAND_IDS.temperature,
      commandType: "SET_TARGET_TEMPERATURE",
      value: 23.5,
    },
    {
      deviceId: DEVICE_ID,
      commandId: COMMAND_IDS.mode,
      commandType: "SET_THERMOSTAT_MODE",
      value: "MANUAL",
    },
    {
      deviceId: DEVICE_ID,
      commandId: COMMAND_IDS.relay,
      commandType: "SET_RELAY",
      value: true,
    },
  ];

  for (const command of commands) {
    await publisher.publish(command);
  }

  assert.equal(published.length, 3);

  const expectedTypes = [
    "SET_TARGET_TEMPERATURE",
    "SET_THERMOSTAT_MODE",
    "SET_RELAY",
  ];

  const expectedValues = [23.5, "MANUAL", true];

  for (let index = 0; index < published.length; index += 1) {
    const message = published[index];
    assert.ok(message);

    assert.equal(
      message.topic,
      `homelab/v1/devices/${DEVICE_ID}/commands`,
    );

    assert.deepEqual(message.options, {
      qos: 1,
      retain: false,
    });

    const payload = JSON.parse(message.payload) as Record<string, unknown>;

    assert.equal(payload.protocolVersion, 1);
    assert.equal(payload.commandId, commands[index]?.commandId);
    assert.equal(payload.commandType, expectedTypes[index]);
    assert.equal(payload.value, expectedValues[index]);
    assert.equal(Object.keys(payload).length, 4);
  }

  console.info("[PASS] Temperature command serialized correctly.");
  console.info("[PASS] Thermostat mode command serialized correctly.");
  console.info("[PASS] Relay command serialized correctly.");
  console.info("[PASS] All commands use QoS 1 and retain false.");

  const publishedBeforeInvalid = published.length;

  await expectError(
    () => publisher.publish({
      ...commands[0]!,
      value: 124.1,
    } as unknown as PublishDeviceCommandInput),
    "violates the supported command contract",
  );

  await expectError(
    () => publisher.publish({
      ...commands[2]!,
      value: "true",
    } as unknown as PublishDeviceCommandInput),
    "violates the supported command contract",
  );

  await expectError(
    () => publisher.publish({
      ...commands[0]!,
      deviceId: "invalid-device-id",
    } as unknown as PublishDeviceCommandInput),
    "violates the supported command contract",
  );

  assert.equal(published.length, publishedBeforeInvalid);

  console.info("[PASS] Invalid values and identifiers rejected before publication.");

  connected = false;

  await expectError(
    () => publisher.publish(commands[0]!),
    "MQTT backend is not connected",
  );

  assert.equal(published.length, publishedBeforeInvalid);

  console.info("[PASS] Disconnected MQTT client rejects publication.");

  connected = true;
  publicationError = new Error("Simulated broker publication failure.");

  await expectError(
    () => publisher.publish(commands[0]!),
    "Simulated broker publication failure",
  );

  assert.equal(published.length, publishedBeforeInvalid);

  console.info("[PASS] Broker publication errors are propagated.");

  console.info("===== ALL COMMAND PUBLISHER CHECKS PASSED =====");
}

main().catch((error: unknown) => {
  console.error("Device command MQTT publisher verification failed:", error);
  process.exitCode = 1;
});
