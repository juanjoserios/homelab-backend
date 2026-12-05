import { z } from "zod";

import type {
  DeviceTelemetryRepository,
} from "../ports/device-telemetry-repository.js";

import type {
  DeviceTelemetryMeasurement,
} from "../ports/device-telemetry-repository.js";

export interface IngestDeviceTelemetryInput {
  deviceId: string;
  protocolVersion?: 1 | 2;
  messageId?: string;
  payloadHash?: string;
  measurements: DeviceTelemetryMeasurement[];
  measuredAt?: Date;
}

export class DeviceTelemetryIngestionError extends Error {
  constructor(
    message: string,
    public readonly code:
      | "DEVICE_NOT_FOUND"
      | "CAPABILITY_NOT_FOUND"
      | "VALUE_TYPE_MISMATCH"
      | "MESSAGE_ID_CONFLICT",
  ) {
    super(message);
    this.name = "DeviceTelemetryIngestionError";
  }
}

export interface DeviceTelemetryIngestionResult {
  deviceId: string;
  homeId: string;
  measurementCount: number;
  measuredAt: Date;
  receivedAt: Date;
  duplicate: boolean;
}

export class DeviceTelemetryIngestionService {
  constructor(
    private readonly repository: DeviceTelemetryRepository,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async ingest(
    input: IngestDeviceTelemetryInput,
  ): Promise<DeviceTelemetryIngestionResult> {
    if (
      !Array.isArray(input.measurements) ||
      input.measurements.length < 1 ||
      input.measurements.length > 100
    ) {
      throw new Error(
        "Telemetry message must contain between 1 and 100 measurements.",
      );
    }

    const protocolVersion = input.protocolVersion ?? 1;

    if (protocolVersion === 2) {
      if (!input.messageId || !z.string().uuid().safeParse(input.messageId).success) {
        throw new Error(
          "Protocol v2 telemetry requires a valid messageId UUID.",
        );
      }

      if (
        !input.payloadHash ||
        !/^[a-f0-9]{64}$/.test(input.payloadHash)
      ) {
        throw new Error(
          "Protocol v2 telemetry requires a SHA-256 payload hash.",
        );
      }
    } else if (input.messageId !== undefined || input.payloadHash !== undefined) {
      throw new Error(
        "Protocol v1 telemetry cannot contain v2 message metadata.",
      );
    }

    const receivedAt = this.now();

    const measuredAt = input.measuredAt
      ? new Date(input.measuredAt)
      : receivedAt;

    if (!Number.isFinite(measuredAt.getTime())) {
      throw new Error("Telemetry measurement timestamp is invalid.");
    }

    const persisted = await this.repository.persist({
      deviceId: input.deviceId,
      protocolVersion,
      messageId: input.messageId,
      payloadHash: input.payloadHash,
      measurements: input.measurements,
      measuredAt,
      receivedAt,
    });

    return {
      ...persisted,
      measuredAt,
      receivedAt,
    };
  }
}
