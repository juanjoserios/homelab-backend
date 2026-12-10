import { randomUUID } from "node:crypto";
import { z } from "zod";

import {
  DeviceCommandError,
} from "./device-command-errors.js";

import type {
  ApplyDeviceCommandResultInput,
  DeviceCommandRecord,
  DeviceCommandRepository,
  DeviceCommandType,
} from "../ports/device-command-repository.js";

import type {
  DeviceCommandPublisher,
} from "../ports/device-command-publisher.js";

const uuidSchema = z.string().uuid();

const commandPayloadSchema = z.discriminatedUnion("commandType", [
  z.object({
    commandType: z.literal("SET_TARGET_TEMPERATURE"),
    value: z.number().finite().min(-39).max(124),
  }).strict(),

  z.object({
    commandType: z.literal("SET_THERMOSTAT_MODE"),
    value: z.enum(["AUTO", "MANUAL"]),
  }).strict(),

  z.object({
    commandType: z.literal("SET_RELAY"),
    value: z.boolean(),
  }).strict(),
]);

const requestMetadataSchema = z.object({
  homeId: uuidSchema,
  deviceId: uuidSchema,
  requestedByUserId: uuidSchema,
  idempotencyKey: z.string().trim().min(1).max(120).optional(),
}).strict();

export interface RequestDeviceCommandInput {
  homeId: string;
  deviceId: string;
  requestedByUserId: string;
  commandType: unknown;
  value: unknown;
  idempotencyKey?: string;
}

export interface DeviceCommandServiceOptions {
  now?: () => Date;
  createId?: () => string;
}

interface CommandMapping {
  capabilityCode: string;
  reportedCapabilityCode: string;
  commandType: DeviceCommandType;
}

function mapCommandType(
  commandType: DeviceCommandType,
): CommandMapping {
  switch (commandType) {
    case "SET_TARGET_TEMPERATURE":
      return {
        capabilityCode: "TARGET_TEMPERATURE",
        reportedCapabilityCode: "TARGET_TEMPERATURE",
        commandType,
      };

    case "SET_THERMOSTAT_MODE":
      return {
        capabilityCode: "THERMOSTAT_MODE",
        reportedCapabilityCode: "THERMOSTAT_MODE",
        commandType,
      };

    case "SET_RELAY":
      return {
        capabilityCode: "RELAY_CONTROL",
        reportedCapabilityCode: "RELAY_OUTPUT",
        commandType,
      };
  }
}

function getErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message.slice(0, 2000);
  }

  return "Unknown MQTT publication error.";
}

export class DeviceCommandService {
  private readonly now: () => Date;
  private readonly createId: () => string;

  constructor(
    private readonly repository: DeviceCommandRepository,
    private readonly publisher: DeviceCommandPublisher,
    options: DeviceCommandServiceOptions = {},
  ) {
    this.now = options.now ?? (() => new Date());
    this.createId = options.createId ?? randomUUID;
  }

  async request(
    input: RequestDeviceCommandInput,
  ): Promise<DeviceCommandRecord> {
    const metadata = requestMetadataSchema.safeParse({
      homeId: input.homeId,
      deviceId: input.deviceId,
      requestedByUserId: input.requestedByUserId,
      idempotencyKey: input.idempotencyKey,
    });

    if (!metadata.success) {
      throw new DeviceCommandError(
        "The command request metadata is invalid.",
        "INVALID_COMMAND",
      );
    }

    const payload = commandPayloadSchema.safeParse({
      commandType: input.commandType,
      value: input.value,
    });

    if (!payload.success) {
      throw new DeviceCommandError(
        "The command type or value is invalid.",
        "INVALID_COMMAND",
      );
    }

    const commandType = payload.data.commandType;
    const value = payload.data.value;
    const mapping = mapCommandType(commandType);

    const prepared = await this.repository.createPending({
      commandId: this.createId(),
      homeId: metadata.data.homeId,
      deviceId: metadata.data.deviceId,
      requestedByUserId: metadata.data.requestedByUserId,
      commandType,
      capabilityCode: mapping.capabilityCode,
      reportedCapabilityCode: mapping.reportedCapabilityCode,
      desiredValue: value,
      idempotencyKey: metadata.data.idempotencyKey,
    });

    // An idempotent replay must not publish the command a second time.
    if (!prepared.created) {
      return prepared.command;
    }

    try {
      await this.publisher.publish({
        deviceId: prepared.command.deviceId,
        commandId: prepared.command.id,
        commandType,
        value,
      });
    } catch (error) {
      await this.repository.markPublishFailed(
        prepared.command.homeId,
        prepared.command.id,
        "MQTT_PUBLISH_FAILED",
        getErrorMessage(error),
        this.now(),
      );

      const failed = await this.repository.findById(
        prepared.command.homeId,
        prepared.command.id,
      );

      return failed ?? prepared.command;
    }

    // SENT means broker publication was acknowledged.
    // It does not mean the device has applied the requested state.
    await this.repository.markSent(
      prepared.command.homeId,
      prepared.command.id,
      this.now(),
    );

    const current = await this.repository.findById(
      prepared.command.homeId,
      prepared.command.id,
    );

    // A very fast device ACK may already have changed the status.
    return current ?? prepared.command;
  }

  async find(
    homeId: string,
    commandId: string,
  ): Promise<DeviceCommandRecord | null> {
    if (
      !uuidSchema.safeParse(homeId).success ||
      !uuidSchema.safeParse(commandId).success
    ) {
      return null;
    }

    return this.repository.findById(homeId, commandId);
  }

  async handleResult(
    input: ApplyDeviceCommandResultInput,
  ): Promise<boolean> {
    return this.repository.applyResult(input);
  }
}
