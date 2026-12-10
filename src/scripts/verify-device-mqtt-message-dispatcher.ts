import assert from "node:assert/strict";
import type { MqttClient } from "mqtt";

import {
  DeviceMqttMessageDispatcher,
} from "../infrastructure/messaging/device-mqtt-message-dispatcher.js";

type IncomingPacket = Parameters<MqttClient["handleMessage"]>[0];
type MessageCallback = Parameters<MqttClient["handleMessage"]>[1];

async function deliver(
  client: MqttClient,
  topic: string,
  payload: string,
): Promise<Error | undefined> {
  return new Promise((resolve) => {
    const packet = {
      topic,
      payload: Buffer.from(payload),
      messageId: 1,
    } as IncomingPacket;

    client.handleMessage(packet, (error?: Error) => {
      resolve(error);
    });
  });
}

async function main(): Promise<void> {
  let originalHandlerCalls = 0;

  const originalHandler = (
    _packet: IncomingPacket,
    callback: MessageCallback,
  ): void => {
    originalHandlerCalls += 1;
    callback();
  };

  const fakeClient = {
    handleMessage: originalHandler,
  } as unknown as MqttClient;

  const dispatcher = new DeviceMqttMessageDispatcher(fakeClient);

  const telemetryTopics: string[] = [];
  const resultTopics: string[] = [];

  const unregisterTelemetry = dispatcher.register(
    "homelab/v1/devices/+/telemetry",
    async (topic, payload) => {
      telemetryTopics.push(`${topic}:${payload.toString("utf8")}`);
    },
  );

  const unregisterResults = dispatcher.register(
    "homelab/v1/devices/+/command-results",
    async (topic, payload) => {
      resultTopics.push(`${topic}:${payload.toString("utf8")}`);
    },
  );

  dispatcher.start();

  assert.notEqual(fakeClient.handleMessage, originalHandler);

  // Both consumers share the same handler without overwriting one another.
  const telemetryError = await deliver(
    fakeClient,
    "homelab/v1/devices/20000000-0000-4000-8000-000000000002/telemetry",
    '{"protocolVersion":2}',
  );

  const resultError = await deliver(
    fakeClient,
    "homelab/v1/devices/20000000-0000-4000-8000-000000000002/command-results",
    '{"protocolVersion":1}',
  );

  assert.equal(telemetryError, undefined);
  assert.equal(resultError, undefined);

  assert.equal(telemetryTopics.length, 1);
  assert.equal(resultTopics.length, 1);
  assert.equal(originalHandlerCalls, 0);

  console.info("[PASS] Telemetry and command results dispatched independently.");

  // Unrelated topics are forwarded to the original MQTT handler.
  const unrelatedError = await deliver(
    fakeClient,
    "homelab/v1/devices/20000000-0000-4000-8000-000000000002/availability",
    '{"available":true}',
  );

  assert.equal(unrelatedError, undefined);
  assert.equal(originalHandlerCalls, 1);

  console.info("[PASS] Unmatched topics preserve original MQTT handling.");

  // Removing telemetry does not stop the command result consumer.
  unregisterTelemetry();

  await deliver(
    fakeClient,
    "homelab/v1/devices/20000000-0000-4000-8000-000000000002/telemetry",
    '{"protocolVersion":2}',
  );

  await deliver(
    fakeClient,
    "homelab/v1/devices/20000000-0000-4000-8000-000000000002/command-results",
    '{"protocolVersion":1}',
  );

  assert.equal(telemetryTopics.length, 1);
  assert.equal(resultTopics.length, 2);
  assert.equal(originalHandlerCalls, 2);

  console.info("[PASS] Removing one consumer preserves the other.");

  // A processing error is propagated to the MQTT acknowledgement callback.
  const unregisterFailure = dispatcher.register(
    "homelab/v1/devices/+/command-results",
    async () => {
      throw new Error("Simulated persistence failure.");
    },
  );

  const processingError = await deliver(
    fakeClient,
    "homelab/v1/devices/20000000-0000-4000-8000-000000000002/command-results",
    '{"protocolVersion":1}',
  );

  assert.ok(processingError);
  assert.match(processingError.message, /Simulated persistence failure/);

  console.info("[PASS] Handler failures propagate to MQTT acknowledgement.");

  unregisterFailure();
  unregisterResults();

  await dispatcher.stop();

  assert.equal(fakeClient.handleMessage, originalHandler);

  console.info("[PASS] Original MQTT handler restored after last consumer stops.");

  // MQTT wildcard edge cases.
  const systemClient = {
    handleMessage: originalHandler,
  } as unknown as MqttClient;

  const systemDispatcher = new DeviceMqttMessageDispatcher(systemClient);
  let wildcardCalls = 0;

  systemDispatcher.register(
    "+/control/#",
    async () => {
      wildcardCalls += 1;
    },
  );

  systemDispatcher.start();

  await deliver(
    systemClient,
    "$CONTROL/control/dynamic-security",
    "{}",
  );

  assert.equal(wildcardCalls, 0);

  await systemDispatcher.stop();

  console.info("[PASS] MQTT wildcard filters do not match system topics accidentally.");

  console.info("===== ALL MQTT DISPATCHER CHECKS PASSED =====");
}

main().catch((error: unknown) => {
  console.error("MQTT dispatcher verification failed:", error);
  process.exitCode = 1;
});
