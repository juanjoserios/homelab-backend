import { z } from "zod";

const deviceIdSchema = z.string().uuid();

export const DEVICE_MQTT_ROOT = "homelab/v1/devices";

export const DEVICE_TELEMETRY_TOPIC_FILTER =
  `${DEVICE_MQTT_ROOT}/+/telemetry`;

export const DEVICE_COMMAND_RESULTS_TOPIC_FILTER =
  `${DEVICE_MQTT_ROOT}/+/command-results`;

export type DeviceMqttChannel =
  | "telemetry"
  | "commands"
  | "command-results";

const validateDeviceId = (deviceId: string): string => {
  return deviceIdSchema.parse(deviceId);
};

export const deviceTelemetryTopic = (
  deviceId: string,
): string => {
  return `${DEVICE_MQTT_ROOT}/${validateDeviceId(deviceId)}/telemetry`;
};

export const deviceCommandsTopic = (
  deviceId: string,
): string => {
  return `${DEVICE_MQTT_ROOT}/${validateDeviceId(deviceId)}/commands`;
};

export const deviceCommandResultsTopic = (
  deviceId: string,
): string => {
  return `${DEVICE_MQTT_ROOT}/${validateDeviceId(deviceId)}/command-results`;
};

export const deviceTopicFor = (
  deviceId: string,
  channel: DeviceMqttChannel,
): string => {
  switch (channel) {
    case "telemetry":
      return deviceTelemetryTopic(deviceId);

    case "commands":
      return deviceCommandsTopic(deviceId);

    case "command-results":
      return deviceCommandResultsTopic(deviceId);
  }
};

export const parseDeviceTelemetryTopic = (
  topic: string,
): string | null => {
  const prefix = `${DEVICE_MQTT_ROOT}/`;
  const suffix = "/telemetry";

  if (!topic.startsWith(prefix) || !topic.endsWith(suffix)) {
    return null;
  }

  const deviceId = topic.slice(
    prefix.length,
    -suffix.length,
  );

  const parsed = deviceIdSchema.safeParse(deviceId);

  return parsed.success ? parsed.data : null;
};

export const parseDeviceCommandResultsTopic = (
  topic: string,
): string | null => {
  const prefix = `${DEVICE_MQTT_ROOT}/`;
  const suffix = "/command-results";

  if (!topic.startsWith(prefix) || !topic.endsWith(suffix)) {
    return null;
  }

  const deviceId = topic.slice(
    prefix.length,
    -suffix.length,
  );

  const parsed = deviceIdSchema.safeParse(deviceId);

  return parsed.success ? parsed.data : null;
};
