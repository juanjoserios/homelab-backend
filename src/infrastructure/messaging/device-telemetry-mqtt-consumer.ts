import { createHash } from "node:crypto";

import type { FastifyBaseLogger } from "fastify";
import type { MqttClient } from "mqtt";

import {
  DeviceTelemetryIngestionError,
  DeviceTelemetryIngestionService,
} from "../../application/devices/device-telemetry-ingestion-service.js";

import {
  DEVICE_TELEMETRY_TOPIC_FILTER,
  parseDeviceTelemetryTopic,
} from "../../messaging/mqtt/device-topics.js";

import {
  deviceTelemetryMessageSchema,
} from "../../messaging/mqtt/device-mqtt-schemas.js";

const MAX_PAYLOAD_BYTES = 65_536;
const MAX_PROCESSING_ATTEMPTS = 3;
const INITIAL_RETRY_DELAY_MS = 250;
const CONNECTION_TIMEOUT_MS = 15_000;

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, milliseconds);
  });
}

function toError(error: unknown): Error {
  return error instanceof Error
    ? error
    : new Error("Unknown MQTT message processing error.");
}

export class DeviceTelemetryMqttConsumer {
  private started = false;
  private subscribed = false;

  private originalHandleMessage:
    | MqttClient["handleMessage"]
    | undefined;

  private inFlight: Promise<void> = Promise.resolve();

  private metrics = {
    receivedMessages: 0,
    persistedMessages: 0,
    duplicateMessages: 0,
    rejectedMessages: 0,
    processingFailures: 0,
  };

  constructor(
    private readonly client: MqttClient,
    private readonly ingestion: DeviceTelemetryIngestionService,
    private readonly logger: FastifyBaseLogger,
    private readonly connectOnStart = false,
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
    this.originalHandleMessage = this.client.handleMessage;

    this.client.handleMessage = (packet, callback): void => {
      if (!this.started) {
        callback();
        return;
      }

      this.metrics.receivedMessages += 1;

      const processing = this.processWithRetry(
        packet.topic,
        Buffer.from(packet.payload),
      );

      this.inFlight = processing.catch(() => undefined);

      void processing.then(
        () => callback(),
        (error: unknown) => {
          const normalized = toError(error);

          this.logger.error(
            {
              err: normalized,
              topic: packet.topic,
              messageId: packet.messageId,
            },
            "Device telemetry processing failed after retries",
          );

          callback(normalized);
        },
      );
    };

    try {
      const connectionPromise = this.waitForConnection();

      if (this.connectOnStart) {
        this.client.connect();
      }

      await connectionPromise;

      const grants = await this.client.subscribeAsync(
        DEVICE_TELEMETRY_TOPIC_FILTER,
        { qos: 1 },
      );

      if (
        grants.length !== 1 ||
        grants[0]?.qos === 128 ||
        grants[0]?.qos !== 1
      ) {
        throw new Error(
          "MQTT broker did not grant the telemetry subscription at QoS 1.",
        );
      }

      this.subscribed = true;

      this.logger.info(
        {
          topic: DEVICE_TELEMETRY_TOPIC_FILTER,
          qos: 1,
        },
        "Device telemetry consumer subscribed",
      );
    } catch (error) {
      this.started = false;
      this.restoreMessageHandler();
      throw error;
    }
  }

  async stop(): Promise<void> {
    if (!this.started) {
      return;
    }

    // The MQTT connection must be closed before stop() is called.
    // We deliberately preserve the broker-side subscription so that
    // the persistent MQTT session can resume on the next startup.
    await this.inFlight;

    this.started = false;
    this.subscribed = false;

    this.restoreMessageHandler();

    this.logger.info("Device telemetry consumer stopped");
  }

  private restoreMessageHandler(): void {
    if (this.originalHandleMessage) {
      this.client.handleMessage = this.originalHandleMessage;
      this.originalHandleMessage = undefined;
    }
  }

  private async waitForConnection(): Promise<void> {
    if (this.client.connected) {
      return;
    }

    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => {
        cleanup();
        reject(
          new Error("MQTT backend connection timeout."),
        );
      }, CONNECTION_TIMEOUT_MS);

      const onConnect = (): void => {
        cleanup();
        resolve();
      };

      const cleanup = (): void => {
        clearTimeout(timeout);
        this.client.removeListener("connect", onConnect);
      };

      this.client.once("connect", onConnect);

      if (this.client.connected) {
        cleanup();
        resolve();
      }
    });
  }

  private async processWithRetry(
    topic: string,
    payload: Buffer,
  ): Promise<void> {
    let lastError: Error | undefined;

    for (
      let attempt = 1;
      attempt <= MAX_PROCESSING_ATTEMPTS;
      attempt += 1
    ) {
      try {
        await this.processMessage(topic, payload);
        return;
      } catch (error) {
        lastError = toError(error);

        if (attempt < MAX_PROCESSING_ATTEMPTS) {
          const waitMs =
            INITIAL_RETRY_DELAY_MS * 2 ** (attempt - 1);

          this.logger.warn(
            {
              topic,
              attempt,
              retryInMs: waitMs,
              err: lastError,
            },
            "Retrying device telemetry processing",
          );

          await delay(waitMs);
        }
      }
    }

    this.metrics.processingFailures += 1;

    throw lastError ?? new Error(
      "Device telemetry processing failed.",
    );
  }

  private async processMessage(
    topic: string,
    payload: Buffer,
  ): Promise<void> {
    const topicDeviceId = parseDeviceTelemetryTopic(topic);

    if (!topicDeviceId) {
      this.metrics.rejectedMessages += 1;

      this.logger.warn(
        { topic },
        "Ignoring message with invalid telemetry topic",
      );
      return;
    }

    if (payload.byteLength === 0 || payload.byteLength > MAX_PAYLOAD_BYTES) {
      this.metrics.rejectedMessages += 1;

      this.logger.warn(
        {
          topic,
          payloadBytes: payload.byteLength,
        },
        "Ignoring telemetry payload with invalid size",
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
        "Ignoring malformed telemetry JSON",
      );
      return;
    }

    const parsed = deviceTelemetryMessageSchema.safeParse(rawPayload);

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
        "Ignoring telemetry payload that violates the supported protocol",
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
        "Ignoring telemetry device ID mismatch",
      );
      return;
    }

    try {
      const protocolVersion = parsed.data.protocolVersion;

      const payloadHash = protocolVersion === 2
        ? createHash("sha256").update(payload).digest("hex")
        : undefined;

      const result = await this.ingestion.ingest({
        deviceId: topicDeviceId,
        protocolVersion,
        messageId: protocolVersion === 2
          ? parsed.data.messageId
          : undefined,
        payloadHash,
        measurements: parsed.data.measurements,
        measuredAt: parsed.data.measuredAt
          ? new Date(parsed.data.measuredAt)
          : undefined,
      });

      if (result.duplicate) {
        this.metrics.duplicateMessages += 1;

        this.logger.debug(
          {
            deviceId: result.deviceId,
            homeId: result.homeId,
            messageId: parsed.data.protocolVersion === 2
              ? parsed.data.messageId
              : undefined,
          },
          "Duplicate device telemetry ignored",
        );

        return;
      }

      this.metrics.persistedMessages += 1;

      this.logger.debug(
        {
          deviceId: result.deviceId,
          homeId: result.homeId,
          measurementCount: result.measurementCount,
          measuredAt: result.measuredAt,
          receivedAt: result.receivedAt,
          protocolVersion,
        },
        "Device telemetry persisted",
      );
    } catch (error) {
      if (error instanceof DeviceTelemetryIngestionError) {
        this.metrics.rejectedMessages += 1;

        this.logger.warn(
          {
            topic,
            deviceId: topicDeviceId,
            code: error.code,
            message: error.message,
          },
          "Device telemetry rejected by application rules",
        );

        return;
      }

      throw error;
    }
  }
}
