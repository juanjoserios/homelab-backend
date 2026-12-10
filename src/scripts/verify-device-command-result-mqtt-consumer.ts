import assert from "node:assert/strict";
import type { MqttClient } from "mqtt";

import {
  DeviceCommandResultMqttConsumer,
} from "../infrastructure/messaging/device-command-result-mqtt-consumer.js";

import {
  DeviceMqttMessageDispatcher,
} from "../infrastructure/messaging/device-mqtt-message-dispatcher.js";

import type {
  ApplyDeviceCommandResultInput,
} from "../application/ports/device-command-repository.js";

import type {
  DeviceCommandService,
} from "../application/devices/device-command-service.js";

import {
  DEVICE_COMMAND_RESULTS_TOPIC_FILTER,
} from "../messaging/mqtt/device-topics.js";

const DEVICE_ID = "20000000-0000-4000-8000-000000000002";
const OTHER_DEVICE_ID = "20000000-0000-4000-8000-000000000003";
const COMMAND_ID = "40000000-0000-4000-8000-000000000004";

const TOPIC =
  `homelab/v1/devices/${DEVICE_ID}/command-results`;

type IncomingPacket = Parameters<MqttClient["handleMessage"]>[0];
type MessageCallback = Parameters<MqttClient["handleMessage"]>[1];

async function deliver(
  client: MqttClient,
  topic: string,
  payload: Buffer | string,
): Promise<Error | undefined> {
  return new Promise((resolve) => {
    const packet = {
      topic,
      payload: Buffer.isBuffer(payload) ? payload : Buffer.from(payload),
      messageId: 1,
    } as IncomingPacket;

    client.handleMessage(packet, (error?: Error) => {
      resolve(error);
    });
  });
}

async function main(): Promise<void> {
  const appliedResults: ApplyDeviceCommandResultInput[] = [];

  let resultMode: "APPLY" | "IGNORE" | "FAIL" = "APPLY";
  let originalHandlerCalls = 0;
  const subscriptions: Array<{
    topic: string;
    qos: number;
  }> = [];

  const originalHandler = (
    _packet: IncomingPacket,
    callback: MessageCallback,
  ): void => {
    originalHandlerCalls += 1;
    callback();
  };

  const fakeClient = {
    connected: true,
    handleMessage: originalHandler,

    subscribeAsync: async (
      topic: string,
      options: { qos: number },
    ) => {
      subscriptions.push({
        topic,
        qos: options.qos,
      });

      return [{
        topic,
        qos: options.qos,
      }];
    },
  } as unknown as MqttClient;

  const fakeService = {
    handleResult: async (input: ApplyDeviceCommandResultInput) => {
      appliedResults.push(input);

      if (resultMode === "FAIL") {
        throw new Error("Simulated database persistence failure.");
      }

      return resultMode === "APPLY";
    },
  } as unknown as DeviceCommandService;

  const dispatcher = new DeviceMqttMessageDispatcher(fakeClient);

  const consumer = new DeviceCommandResultMqttConsumer(
    fakeClient,
    fakeService,
    {
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
      debug: () => undefined,
    } as never,
    false,
    dispatcher,
  );

  // 1. Consumer startup and QoS 1 subscription.
  await consumer.start();

  assert.equal(consumer.isSubscribed(), true);
  assert.deepEqual(subscriptions, [{
    topic: DEVICE_COMMAND_RESULTS_TOPIC_FILTER,
    qos: 1,
  }]);

  console.info("[PASS] Consumer subscribes to command results at QoS 1.");

  const validResult = {
    protocolVersion: 1,
    commandId: COMMAND_ID,
    deviceId: DEVICE_ID,
    status: "ACKNOWLEDGED",
    capabilityCode: "TARGET_TEMPERATURE",
    reportedValue: 23.5,
    errorCode: null,
    completedAt: "2026-12-09T01:00:00.000Z",
  };

  // 2. Valid result is passed to the application service.
  const validError = await deliver(
    fakeClient,
    TOPIC,
    JSON.stringify(validResult),
  );

  assert.equal(validError, undefined);
  assert.equal(appliedResults.length, 1);

  assert.deepEqual(appliedResults[0], {
    commandId: COMMAND_ID,
    deviceId: DEVICE_ID,
    status: "ACKNOWLEDGED",
    capabilityCode: "TARGET_TEMPERATURE",
    reportedValue: 23.5,
    errorCode: null,
    completedAt: new Date(validResult.completedAt),
  });

  assert.equal(consumer.getMetrics().appliedResults, 1);

  console.info("[PASS] Valid ACK is translated and delegated to the application service.");

  // 3. A result published on an invalid device topic is rejected.
  const invalidTopicError = await deliver(
    fakeClient,
    `homelab/v1/devices/not-a-uuid/command-results`,
    JSON.stringify(validResult),
  );

  assert.equal(invalidTopicError, undefined);
  assert.equal(consumer.getMetrics().rejectedMessages, 1);
  assert.equal(appliedResults.length, 1);

  console.info("[PASS] Invalid result topic rejected.");

  // 4. Payload device ID must match the topic device ID.
  const mismatchedDevice = await deliver(
    fakeClient,
    TOPIC,
    JSON.stringify({
      ...validResult,
      deviceId: OTHER_DEVICE_ID,
    }),
  );

  assert.equal(mismatchedDevice, undefined);
  assert.equal(consumer.getMetrics().rejectedMessages, 2);
  assert.equal(appliedResults.length, 1);

  console.info("[PASS] Topic and payload device ID mismatch rejected.");

  // 5. Malformed JSON is rejected without failing the MQTT handler.
  const malformed = await deliver(
    fakeClient,
    TOPIC,
    "{invalid-json",
  );

  assert.equal(malformed, undefined);
  assert.equal(consumer.getMetrics().rejectedMessages, 3);

  console.info("[PASS] Malformed JSON rejected.");

  // 6. Invalid result contract is rejected.
  const invalidContract = await deliver(
    fakeClient,
    TOPIC,
    JSON.stringify({
      ...validResult,
      status: "PENDING",
    }),
  );

  assert.equal(invalidContract, undefined);
  assert.equal(consumer.getMetrics().rejectedMessages, 4);

  console.info("[PASS] Invalid command result contract rejected.");

  // 7. Oversized payload is rejected.
  const oversized = await deliver(
    fakeClient,
    TOPIC,
    Buffer.alloc(65_537, 65),
  );

  assert.equal(oversized, undefined);
  assert.equal(consumer.getMetrics().rejectedMessages, 5);

  console.info("[PASS] Oversized result payload rejected.");

  // 8. Unknown/duplicate results are ignored.
  resultMode = "IGNORE";

  const duplicate = await deliver(
    fakeClient,
    TOPIC,
    JSON.stringify({
      ...validResult,
      commandId: "50000000-0000-4000-8000-000000000005",
    }),
  );

  assert.equal(duplicate, undefined);
  assert.equal(consumer.getMetrics().ignoredResults, 1);

  console.info("[PASS] Unknown or duplicate result ignored.");

  // 9. Persistence errors propagate to the MQTT callback.
  resultMode = "FAIL";

  const persistenceFailure = await deliver(
    fakeClient,
    TOPIC,
    JSON.stringify({
      ...validResult,
      commandId: "60000000-0000-4000-8000-000000000006",
    }),
  );

  assert.ok(persistenceFailure);
  assert.match(
    persistenceFailure.message,
    /Simulated database persistence failure/,
  );

  assert.equal(consumer.getMetrics().processingFailures, 1);

  console.info("[PASS] Persistence failure propagates for MQTT redelivery.");

  // 10. Unmatched topics retain original handling.
  await deliver(
    fakeClient,
    `homelab/v1/devices/${DEVICE_ID}/availability`,
    "{}",
  );

  assert.equal(originalHandlerCalls, 1);

  console.info("[PASS] Unmatched topics use the original MQTT handler.");

  // 11. Stop unregisters the command result handler.
  await consumer.stop();

  assert.equal(consumer.isSubscribed(), false);
  assert.equal(fakeClient.handleMessage, originalHandler);

  console.info("[PASS] Consumer stop restores the original MQTT handler.");

  console.info("===== ALL COMMAND RESULT CONSUMER CHECKS PASSED =====");
  console.info("Delegated results:", appliedResults.length);
}

main().catch((error: unknown) => {
  console.error("Device command result consumer verification failed:", error);
  process.exitCode = 1;
});
