import type { FastifyBaseLogger } from "fastify";
import type { MqttClient } from "mqtt";

import {
  DeviceCommandService,
} from "../../application/devices/device-command-service.js";

import {
  DEVICE_COMMAND_RESULTS_TOPIC_FILTER,
  parseDeviceCommandResultsTopic,
} from "../../messaging/mqtt/device-topics.js";

import {
  deviceCommandResultSchema,
} from "../../messaging/mqtt/device-mqtt-schemas.js";

import {
  DeviceMqttMessageDispatcher,
} from "./device-mqtt-message-dispatcher.js";

const MAX_PAYLOAD_BYTES = 65_536;
const CONNECTION_TIMEOUT_MS = 15_000;

function toError(error: unknown): Error {
  return error instanceof Error
    ? error
    : new Error("Unknown MQTT command result processing error.");
}

export class DeviceCommandResultMqttConsumer {
  private started = false;
  private subscribed = false;

  private unregisterHandler: (() => void) | undefined;

  private metrics = {
    receivedMessages: 0,
    appliedResults: 0,
    ignoredResults: 0,
    rejectedMessages: 0,
    processingFailures: 0,
  };

  constructor(
    private readonly client: MqttClient,
    private readonly commands: DeviceCommandService,
    private readonly logger: FastifyBaseLogger,
    private readonly connectOnStart = false,
    private readonly dispatcher?: DeviceMqttMessageDispatcher,
  ) {}

  isSubscribed(): boolean {
    return this.started && this.subscribed;
  }

  getMetrics(): Readonly<typeof this.metrics> {
    return { ...this.metrics };
  }

  async start(): Promise<void> {
    if (this.started) {
      return;
    }

    this.started = true;

    const messageDispatcher =
      this.dispatcher ??
      new DeviceMqttMessageDispatcher(this.client);

    this.unregisterHandler = messageDispatcher.register(
      DEVICE_COMMAND_RESULTS_TOPIC_FILTER,
      async (topic, payload) => {
        if (!this.started) {
          return;
        }

        this.metrics.receivedMessages += 1;

        try {
          await this.processMessage(topic, payload);
        } catch (error) {
          this.metrics.processingFailures += 1;

          const normalized = toError(error);

          this.logger.error(
            {
              err: normalized,
              topic,
            },
            "Device command result processing failed",
          );

          // Propagate persistence failures so the MQTT QoS 1 message
          // is not acknowledged as successfully processed.
          throw normalized;
        }
      },
    );

    this.dispatcherInstance = messageDispatcher;
    messageDispatcher.start();

    try {
      const connectionPromise = this.waitForConnection();

      if (this.connectOnStart) {
        this.client.connect();
      }

      await connectionPromise;

      const grants = await this.client.subscribeAsync(
        DEVICE_COMMAND_RESULTS_TOPIC_FILTER,
        { qos: 1 },
      );

      if (
        grants.length !== 1 ||
        grants[0]?.qos === 128 ||
        grants[0]?.qos !== 1
      ) {
        throw new Error(
          "MQTT broker did not grant the command result subscription at QoS 1.",
        );
      }

      this.subscribed = true;

      this.logger.info(
        {
          topic: DEVICE_COMMAND_RESULTS_TOPIC_FILTER,
          qos: 1,
        },
        "Device command result consumer subscribed",
      );
    } catch (error) {
      this.started = false;
      this.subscribed = false;

      this.unregisterHandler?.();
      this.unregisterHandler = undefined;

      await messageDispatcher.stop();
      throw error;
    }
  }

  async stop(): Promise<void> {
    if (!this.started) {
      return;
    }

    this.started = false;
    this.subscribed = false;

    this.unregisterHandler?.();
    this.unregisterHandler = undefined;

    await this.dispatcherInstance?.stop();
    this.logger.info("Device command result consumer stopped");
  }

  private dispatcherInstance:
    | DeviceMqttMessageDispatcher
    | undefined;

  private async waitForConnection(): Promise<void> {
    if (this.client.connected) {
      return;
    }

    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => {
        cleanup();
        reject(new Error("MQTT backend connection timeout."));
      }, CONNECTION_TIMEOUT_MS);

      const onConnect = (): void => {
        cleanup();
        resolve();
      };

      const onError = (error: Error): void => {
        cleanup();
        reject(error);
      };

      const cleanup = (): void => {
        clearTimeout(timeout);
        this.client.removeListener("connect", onConnect);
        this.client.removeListener("error", onError);
      };

      this.client.once("connect", onConnect);
      this.client.once("error", onError);

      if (this.client.connected) {
        cleanup();
        resolve();
      }
    });
  }

  private async processMessage(
    topic: string,
    payload: Buffer,
  ): Promise<void> {
    const topicDeviceId = parseDeviceCommandResultsTopic(topic);

    if (!topicDeviceId) {
      this.metrics.rejectedMessages += 1;

      this.logger.warn(
        { topic },
        "Ignoring command result with invalid MQTT topic",
      );

      return;
    }

    if (
      payload.byteLength === 0 ||
      payload.byteLength > MAX_PAYLOAD_BYTES
    ) {
      this.metrics.rejectedMessages += 1;

      this.logger.warn(
        {
          topic,
          payloadBytes: payload.byteLength,
        },
        "Ignoring command result with invalid payload size",
      );

      return;
    }

    let rawPayload: unknown;

    try {
      rawPayload = JSON.parse(payload.toString("utf8"));
    } catch {
      this.metrics.rejectedMessages += 1;

      this.logger.warn(
        { topic },
        "Ignoring malformed command result JSON",
      );

      return;
    }

    const parsed = deviceCommandResultSchema.safeParse(rawPayload);

    if (!parsed.success) {
      this.metrics.rejectedMessages += 1;

      this.logger.warn(
        {
          topic,
          validationIssues: parsed.error.issues.map((issue) => ({
            path: issue.path.join("."),
            code: issue.code,
          })),
        },
        "Ignoring command result that violates the MQTT contract",
      );

      return;
    }

    if (parsed.data.deviceId !== topicDeviceId) {
      this.metrics.rejectedMessages += 1;

      this.logger.warn(
        {
          topic,
          topicDeviceId,
          payloadDeviceId: parsed.data.deviceId,
        },
        "Ignoring command result device ID mismatch",
      );

      return;
    }

    const applied = await this.commands.handleResult({
      commandId: parsed.data.commandId,
      deviceId: parsed.data.deviceId,
      status: parsed.data.status,
      capabilityCode: parsed.data.capabilityCode,
      reportedValue: parsed.data.reportedValue,
      errorCode: parsed.data.errorCode,
      completedAt: new Date(parsed.data.completedAt),
    });

    if (!applied) {
      this.metrics.ignoredResults += 1;

      this.logger.debug(
        {
          commandId: parsed.data.commandId,
          deviceId: parsed.data.deviceId,
        },
        "Unknown or duplicate device command result ignored",
      );

      return;
    }

    this.metrics.appliedResults += 1;

    this.logger.info(
      {
        commandId: parsed.data.commandId,
        deviceId: parsed.data.deviceId,
        status: parsed.data.status,
        capabilityCode: parsed.data.capabilityCode,
      },
      "Device command result persisted",
    );
  }
}
