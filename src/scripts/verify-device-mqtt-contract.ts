import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import {
  DEVICE_MQTT_ROOT,
  DEVICE_TELEMETRY_TOPIC_FILTER,
  deviceCommandsTopic,
  deviceTelemetryTopic,
  deviceTopicFor,
} from "../messaging/mqtt/device-topics.js";

import {
  deviceCommandMessageSchema,
  deviceTelemetryMessageSchema,
} from "../messaging/mqtt/device-mqtt-schemas.js";

const run = (): void => {
  console.log("===== DEVICE MQTT CONTRACT VERIFICATION =====");

  const deviceId = randomUUID();

  const telemetryTopic =
    deviceTelemetryTopic(deviceId);

  const commandsTopic =
    deviceCommandsTopic(deviceId);

  assert.equal(
    telemetryTopic,
    `${DEVICE_MQTT_ROOT}/${deviceId}/telemetry`,
  );

  assert.equal(
    commandsTopic,
    `${DEVICE_MQTT_ROOT}/${deviceId}/commands`,
  );

  assert.equal(
    deviceTopicFor(deviceId, "telemetry"),
    telemetryTopic,
  );

  assert.equal(
    deviceTopicFor(deviceId, "commands"),
    commandsTopic,
  );

  assert.equal(
    DEVICE_TELEMETRY_TOPIC_FILTER,
    `${DEVICE_MQTT_ROOT}/+/telemetry`,
  );

  console.log("[PASS] Device topic construction.");
  console.log("[PASS] Backend telemetry subscription filter.");

  assert.throws(
    () => deviceTelemetryTopic("not-a-uuid"),
  );

  assert.throws(
    () => deviceCommandsTopic("not-a-uuid"),
  );

  console.log("[PASS] Invalid device identifiers rejected.");

  const telemetry = {
    protocolVersion: 1,
    deviceId,
    measurements: [
      {
        capabilityCode: "TEMPERATURE",
        value: 22.5,
      },
    ],
  };

  const parsedTelemetry =
    deviceTelemetryMessageSchema.parse(telemetry);

  assert.equal(parsedTelemetry.deviceId, deviceId);
  assert.equal(
    parsedTelemetry.measurements[0]?.capabilityCode,
    "TEMPERATURE",
  );

  assert.equal(
    parsedTelemetry.measurements[0]?.value,
    22.5,
  );

  console.log("[PASS] Existing telemetry v1 payload accepted.");

  const telemetryV2 = {
    protocolVersion: 2,
    messageId: randomUUID(),
    deviceId,
    measurements: [
      {
        capabilityCode: "TEMPERATURE",
        value: 22.5,
      },
    ],
  };

  const parsedTelemetryV2 =
    deviceTelemetryMessageSchema.parse(telemetryV2);

  assert.equal(parsedTelemetryV2.protocolVersion, 2);

  if (parsedTelemetryV2.protocolVersion === 2) {
    assert.equal(parsedTelemetryV2.messageId, telemetryV2.messageId);
  }

  console.log("[PASS] Telemetry v2 payload with messageId accepted.");

  assert.equal(
    deviceTelemetryMessageSchema.safeParse({
      ...telemetryV2,
      messageId: undefined,
    }).success,
    false,
  );

  assert.equal(
    deviceTelemetryMessageSchema.safeParse({
      ...telemetryV2,
      messageId: "invalid-message-id",
    }).success,
    false,
  );

  console.log("[PASS] Telemetry v2 without a valid messageId rejected.");

  const invalidTelemetry = {
    ...telemetry,
    protocolVersion: 2,
  };

  assert.equal(
    deviceTelemetryMessageSchema.safeParse(invalidTelemetry).success,
    false,
  );

  assert.equal(
    deviceTelemetryMessageSchema.safeParse({
      ...telemetry,
      measurements: [],
    }).success,
    false,
  );

  assert.equal(
    deviceTelemetryMessageSchema.safeParse({
      ...telemetry,
      unexpectedField: true,
    }).success,
    false,
  );

  assert.equal(
    deviceTelemetryMessageSchema.safeParse({
      ...telemetry,
      deviceId: "invalid-device-id",
    }).success,
    false,
  );

  console.log("[PASS] Invalid telemetry messages rejected.");

  const command = {
    protocolVersion: 1,
    commandId: randomUUID(),
    commandType: "SET_MODE",
    value: "AUTO",
  };

  const parsedCommand =
    deviceCommandMessageSchema.parse(command);

  assert.equal(parsedCommand.commandId, command.commandId);
  assert.equal(parsedCommand.commandType, "SET_MODE");
  assert.equal(parsedCommand.value, "AUTO");

  console.log("[PASS] Existing command v1 payload accepted.");

  assert.equal(
    deviceCommandMessageSchema.safeParse({
      ...command,
      protocolVersion: 2,
    }).success,
    false,
  );

  assert.equal(
    deviceCommandMessageSchema.safeParse({
      ...command,
      commandId: "invalid-command-id",
    }).success,
    false,
  );

  assert.equal(
    deviceCommandMessageSchema.safeParse({
      ...command,
      unexpectedField: true,
    }).success,
    false,
  );

  console.log("[PASS] Invalid command messages rejected.");

  console.log("===== ALL DEVICE MQTT CONTRACT CHECKS PASSED =====");
};

try {
  run();
} catch (error) {
  console.error("Device MQTT contract verification failed:", error);
  process.exitCode = 1;
}
