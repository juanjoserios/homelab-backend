import type { MqttClient } from "mqtt";
import { z } from "zod";

import type {
  DeviceCommandPublisher,
  PublishDeviceCommandInput,
} from "../../application/ports/device-command-publisher.js";

import {
  deviceCommandMessageSchema,
} from "../../messaging/mqtt/device-mqtt-schemas.js";

import {
  deviceCommandsTopic,
} from "../../messaging/mqtt/device-topics.js";

const publishInputSchema = z.discriminatedUnion("commandType", [
  z.object({
    deviceId: z.string().uuid(),
    commandId: z.string().uuid(),
    commandType: z.literal("SET_TARGET_TEMPERATURE"),
    value: z.number().finite().min(-39).max(124),
  }).strict(),

  z.object({
    deviceId: z.string().uuid(),
    commandId: z.string().uuid(),
    commandType: z.literal("SET_THERMOSTAT_MODE"),
    value: z.enum(["AUTO", "MANUAL"]),
  }).strict(),

  z.object({
    deviceId: z.string().uuid(),
    commandId: z.string().uuid(),
    commandType: z.literal("SET_RELAY"),
    value: z.boolean(),
  }).strict(),
]);

export class DeviceCommandMqttPublisher
implements DeviceCommandPublisher {
  constructor(
    private readonly client: MqttClient,
  ) {}

  async publish(input: PublishDeviceCommandInput): Promise<void> {
    const validated = publishInputSchema.safeParse(input);

    if (!validated.success) {
      throw new Error(
        "The outgoing device command violates the supported command contract.",
      );
    }

    if (!this.client.connected) {
      throw new Error(
        "MQTT backend is not connected; device command was not published.",
      );
    }

    const message = deviceCommandMessageSchema.parse({
      protocolVersion: 1,
      commandId: validated.data.commandId,
      commandType: validated.data.commandType,
      value: validated.data.value,
    });

    const topic = deviceCommandsTopic(validated.data.deviceId);
    const payload = JSON.stringify(message);

    // publishAsync resolves after the QoS 1 publication handshake.
    // This is a broker PUBACK, not a device command acknowledgement.
    await this.client.publishAsync(
      topic,
      payload,
      {
        qos: 1,
        retain: false,
      },
    );
  }
}
