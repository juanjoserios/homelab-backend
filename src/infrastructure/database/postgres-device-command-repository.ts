import {
  and,
  eq,
  inArray,
  isNull,
} from "drizzle-orm";

import { db } from "../../database/client.js";

import {
  devices,
} from "../../database/schema/devices.js";

import {
  capabilityTypes,
  deviceCapabilities,
  deviceCapabilityStates,
} from "../../database/schema/capabilities.js";

import {
  commands,
  commandEvents,
} from "../../database/schema/commands.js";

import {
  DeviceCommandError,
} from "../../application/devices/device-command-errors.js";

import type {
  ApplyDeviceCommandResultInput,
  CreatePendingDeviceCommandInput,
  CreatePendingDeviceCommandResult,
  DeviceCommandRecord,
  DeviceCommandRepository,
  DeviceCommandStatus,
  DeviceCommandType,
} from "../../application/ports/device-command-repository.js";

const DEVICE_TELEMETRY_MAX_AGE_MS = 30_000;

interface JoinedCommandRow {
  id: string;
  homeId: string;
  deviceId: string;
  capabilityCode: string;
  desiredValue: unknown;
  status: string;
  createdAt: Date;
  sentAt: Date | null;
  completedAt: Date | null;
  errorCode: string | null;
  errorMessage: string | null;
}

const COMMAND_TYPES_BY_CAPABILITY: Record<
  string,
  DeviceCommandType
> = {
  TARGET_TEMPERATURE: "SET_TARGET_TEMPERATURE",
  THERMOSTAT_MODE: "SET_THERMOSTAT_MODE",
  RELAY_CONTROL: "SET_RELAY",
};

function parseStatus(value: string): DeviceCommandStatus {
  switch (value) {
    case "PENDING":
    case "SENT":
    case "ACKNOWLEDGED":
    case "FAILED":
    case "CANCELLED":
    case "TIMEOUT":
      return value;

    default:
      throw new Error(`Unsupported device command status: ${value}`);
  }
}

function reportedCapabilityFor(
  commandType: DeviceCommandType,
): string {
  return commandType === "SET_RELAY"
    ? "RELAY_OUTPUT"
    : commandType === "SET_TARGET_TEMPERATURE"
      ? "TARGET_TEMPERATURE"
      : "THERMOSTAT_MODE";
}

function toRecord(row: JoinedCommandRow): DeviceCommandRecord {
  const commandType = COMMAND_TYPES_BY_CAPABILITY[row.capabilityCode];

  if (!commandType) {
    throw new Error(
      `Unsupported controllable capability: ${row.capabilityCode}`,
    );
  }

  return {
    id: row.id,
    homeId: row.homeId,
    deviceId: row.deviceId,
    commandType,
    capabilityCode: row.capabilityCode,
    reportedCapabilityCode: reportedCapabilityFor(commandType),
    desiredValue: row.desiredValue,
    status: parseStatus(row.status),
    createdAt: row.createdAt.toISOString(),
    sentAt: row.sentAt?.toISOString() ?? null,
    completedAt: row.completedAt?.toISOString() ?? null,
    errorCode: row.errorCode,
    errorMessage: row.errorMessage,
  };
}

function isSamePrimitive(
  left: unknown,
  right: number | string | boolean,
): boolean {
  return left === right;
}

function reportedValueMatches(
  commandType: DeviceCommandType,
  desiredValue: unknown,
  reportedValue: unknown,
): boolean {
  switch (commandType) {
    case "SET_TARGET_TEMPERATURE":
      return (
        typeof desiredValue === "number" &&
        Number.isFinite(desiredValue) &&
        typeof reportedValue === "number" &&
        Number.isFinite(reportedValue) &&
        Math.abs(reportedValue - desiredValue) <= 0.00051
      );

    case "SET_THERMOSTAT_MODE":
      return (
        (desiredValue === "AUTO" || desiredValue === "MANUAL") &&
        reportedValue === desiredValue
      );

    case "SET_RELAY":
      return (
        typeof desiredValue === "boolean" &&
        reportedValue === desiredValue
      );
  }
}

export class PostgresDeviceCommandRepository
  implements DeviceCommandRepository
{
  constructor(
    private readonly database: typeof db = db,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async createPending(
    input: CreatePendingDeviceCommandInput,
  ): Promise<CreatePendingDeviceCommandResult> {
    return this.database.transaction(async (transaction) => {
      // Idempotent retries are resolved before checking current device
      // availability. A retry must not create or publish another command.
      if (input.idempotencyKey) {
        const [existing] = await transaction
          .select({
            id: commands.id,
            homeId: commands.homeId,
            deviceId: deviceCapabilities.deviceId,
            capabilityCode: capabilityTypes.code,
            desiredValue: commands.desiredValue,
            status: commands.status,
            createdAt: commands.createdAt,
            sentAt: commands.sentAt,
            completedAt: commands.completedAt,
            errorCode: commands.errorCode,
            errorMessage: commands.errorMessage,
          })
          .from(commands)
          .innerJoin(
            deviceCapabilities,
            eq(commands.capabilityId, deviceCapabilities.id),
          )
          .innerJoin(
            capabilityTypes,
            eq(
              deviceCapabilities.capabilityTypeCode,
              capabilityTypes.code,
            ),
          )
          .where(
            and(
              eq(commands.homeId, input.homeId),
              eq(commands.idempotencyKey, input.idempotencyKey),
            ),
          )
          .limit(1);

        if (existing) {
          const record = toRecord(existing);

          if (
            record.deviceId !== input.deviceId ||
            record.capabilityCode !== input.capabilityCode ||
            !isSamePrimitive(record.desiredValue, input.desiredValue)
          ) {
            throw new DeviceCommandError(
              "The idempotency key was already used for a different command.",
              "IDEMPOTENCY_CONFLICT",
            );
          }

          return {
            command: record,
            created: false,
          };
        }
      }

      // Serialize command creation for the same device.
      const [device] = await transaction
        .select({
          id: devices.id,
          status: devices.status,
          lastSeenAt: devices.lastSeenAt,
        })
        .from(devices)
        .where(
          and(
            eq(devices.id, input.deviceId),
            eq(devices.homeId, input.homeId),
            isNull(devices.deletedAt),
          ),
        )
        .limit(1)
        .for("update");

      if (!device) {
        throw new DeviceCommandError(
          "The device does not exist or does not belong to this home.",
          "DEVICE_NOT_FOUND",
        );
      }

      const telemetryAge = device.lastSeenAt
        ? this.now().getTime() - device.lastSeenAt.getTime()
        : Number.POSITIVE_INFINITY;

      if (
        device.status !== "ONLINE" ||
        !device.lastSeenAt ||
        telemetryAge > DEVICE_TELEMETRY_MAX_AGE_MS
      ) {
        throw new DeviceCommandError(
          "The device is offline or its telemetry is stale.",
          "DEVICE_OFFLINE",
        );
      }

      // The bridge protocol addresses the default capability instance.
      const [capability] = await transaction
        .select({
          id: deviceCapabilities.id,
          code: capabilityTypes.code,
          dataType: capabilityTypes.dataType,
          isControllable: capabilityTypes.isControllable,
        })
        .from(deviceCapabilities)
        .innerJoin(
          capabilityTypes,
          eq(
            deviceCapabilities.capabilityTypeCode,
            capabilityTypes.code,
          ),
        )
        .where(
          and(
            eq(deviceCapabilities.homeId, input.homeId),
            eq(deviceCapabilities.deviceId, input.deviceId),
            eq(deviceCapabilities.capabilityTypeCode, input.capabilityCode),
            eq(deviceCapabilities.instanceKey, "default"),
            eq(deviceCapabilities.enabled, true),
            isNull(deviceCapabilities.deletedAt),
          ),
        )
        .limit(1);

      if (
        !capability ||
        !capability.isControllable ||
        capability.code !== input.capabilityCode
      ) {
        throw new DeviceCommandError(
          "The requested controllable capability is not enabled on the device.",
          "CAPABILITY_NOT_FOUND",
        );
      }

      const expectedDataType =
        input.commandType === "SET_TARGET_TEMPERATURE"
          ? "NUMBER"
          : input.commandType === "SET_THERMOSTAT_MODE"
            ? "STRING"
            : "BOOLEAN";

      if (capability.dataType !== expectedDataType) {
        throw new DeviceCommandError(
          "The capability data type does not match the command.",
          "INVALID_COMMAND",
        );
      }

      // Do not allow overlapping state transitions on one device.
      const [activeCommand] = await transaction
        .select({
          id: commands.id,
        })
        .from(commands)
        .innerJoin(
          deviceCapabilities,
          eq(commands.capabilityId, deviceCapabilities.id),
        )
        .where(
          and(
            eq(commands.homeId, input.homeId),
            eq(deviceCapabilities.deviceId, input.deviceId),
            inArray(commands.status, ["PENDING", "SENT"]),
          ),
        )
        .limit(1);

      if (activeCommand) {
        throw new DeviceCommandError(
          "Another command is already pending for this device.",
          "COMMAND_IN_PROGRESS",
        );
      }

      // Enforce operating mode on the server, not only in the UI.
      if (
        input.commandType === "SET_TARGET_TEMPERATURE" ||
        input.commandType === "SET_RELAY"
      ) {
        const [mode] = await transaction
          .select({
            reportedValue: deviceCapabilityStates.reportedValue,
          })
          .from(deviceCapabilities)
          .innerJoin(
            capabilityTypes,
            eq(
              deviceCapabilities.capabilityTypeCode,
              capabilityTypes.code,
            ),
          )
          .leftJoin(
            deviceCapabilityStates,
            and(
              eq(
                deviceCapabilityStates.capabilityId,
                deviceCapabilities.id,
              ),
              eq(
                deviceCapabilityStates.homeId,
                deviceCapabilities.homeId,
              ),
            ),
          )
          .where(
            and(
              eq(deviceCapabilities.homeId, input.homeId),
              eq(deviceCapabilities.deviceId, input.deviceId),
              eq(capabilityTypes.code, "THERMOSTAT_MODE"),
              eq(deviceCapabilities.instanceKey, "default"),
              eq(deviceCapabilities.enabled, true),
              isNull(deviceCapabilities.deletedAt),
            ),
          )
          .limit(1);

        const requiredMode =
          input.commandType === "SET_TARGET_TEMPERATURE"
            ? "AUTO"
            : "MANUAL";

        if (mode?.reportedValue !== requiredMode) {
          throw new DeviceCommandError(
            `This command requires the thermostat to be in ${requiredMode} mode.`,
            "INVALID_OPERATING_MODE",
          );
        }
      }

      const createdAt = this.now();

      await transaction
        .insert(commands)
        .values({
          id: input.commandId,
          homeId: input.homeId,
          capabilityId: capability.id,
          requestedByUserId: input.requestedByUserId,
          idempotencyKey: input.idempotencyKey ?? null,
          desiredValue: input.desiredValue,
          status: "PENDING",
          createdAt,
        });

      await transaction
        .insert(deviceCapabilityStates)
        .values({
          capabilityId: capability.id,
          homeId: input.homeId,
          desiredValue: input.desiredValue,
          updatedAt: createdAt,
        })
        .onConflictDoUpdate({
          target: deviceCapabilityStates.capabilityId,
          set: {
            desiredValue: input.desiredValue,
            updatedAt: createdAt,
          },
        });

      await transaction
        .insert(commandEvents)
        .values({
          commandId: input.commandId,
          homeId: input.homeId,
          sequence: 1,
          status: "PENDING",
          occurredAt: createdAt,
          actorUserId: input.requestedByUserId,
          details: {
            commandType: input.commandType,
            capabilityCode: input.capabilityCode,
            reportedCapabilityCode: input.reportedCapabilityCode,
            desiredValue: input.desiredValue,
          },
        });

      return {
        command: {
          id: input.commandId,
          homeId: input.homeId,
          deviceId: input.deviceId,
          commandType: input.commandType,
          capabilityCode: input.capabilityCode,
          reportedCapabilityCode: input.reportedCapabilityCode,
          desiredValue: input.desiredValue,
          status: "PENDING",
          createdAt: createdAt.toISOString(),
          sentAt: null,
          completedAt: null,
          errorCode: null,
          errorMessage: null,
        },
        created: true,
      };
    });
  }

  async markSent(
    homeId: string,
    commandId: string,
    sentAt: Date,
  ): Promise<void> {
    await this.database.transaction(async (transaction) => {
      const [command] = await transaction
        .select({
          status: commands.status,
        })
        .from(commands)
        .where(
          and(
            eq(commands.homeId, homeId),
            eq(commands.id, commandId),
          ),
        )
        .limit(1)
        .for("update");

      if (!command) {
        throw new Error("The command to mark as SENT does not exist.");
      }

      // A fast device ACK can arrive before publishAsync resolves.
      if (command.status !== "PENDING") {
        return;
      }

      await transaction
        .update(commands)
        .set({
          status: "SENT",
          sentAt,
        })
        .where(
          and(
            eq(commands.homeId, homeId),
            eq(commands.id, commandId),
            eq(commands.status, "PENDING"),
          ),
        );

      await transaction
        .insert(commandEvents)
        .values({
          commandId,
          homeId,
          sequence: 2,
          status: "SENT",
          occurredAt: sentAt,
          details: {
            transport: "MQTT",
            qos: 1,
          },
        });
    });
  }

  async markPublishFailed(
    homeId: string,
    commandId: string,
    errorCode: string,
    errorMessage: string,
    completedAt: Date,
  ): Promise<void> {
    await this.database.transaction(async (transaction) => {
      const [command] = await transaction
        .select({
          status: commands.status,
        })
        .from(commands)
        .where(
          and(
            eq(commands.homeId, homeId),
            eq(commands.id, commandId),
          ),
        )
        .limit(1)
        .for("update");

      if (!command) {
        throw new Error("The command to mark as FAILED does not exist.");
      }

      if (command.status !== "PENDING") {
        return;
      }

      await transaction
        .update(commands)
        .set({
          status: "FAILED",
          completedAt,
          errorCode: errorCode.slice(0, 80),
          errorMessage: errorMessage.slice(0, 2000),
        })
        .where(
          and(
            eq(commands.homeId, homeId),
            eq(commands.id, commandId),
            eq(commands.status, "PENDING"),
          ),
        );

      await transaction
        .insert(commandEvents)
        .values({
          commandId,
          homeId,
          sequence: 2,
          status: "FAILED",
          occurredAt: completedAt,
          details: {
            errorCode,
            errorMessage: errorMessage.slice(0, 2000),
          },
        });
    });
  }

  async findById(
    homeId: string,
    commandId: string,
  ): Promise<DeviceCommandRecord | null> {
    const [row] = await this.database
      .select({
        id: commands.id,
        homeId: commands.homeId,
        deviceId: deviceCapabilities.deviceId,
        capabilityCode: capabilityTypes.code,
        desiredValue: commands.desiredValue,
        status: commands.status,
        createdAt: commands.createdAt,
        sentAt: commands.sentAt,
        completedAt: commands.completedAt,
        errorCode: commands.errorCode,
        errorMessage: commands.errorMessage,
      })
      .from(commands)
      .innerJoin(
        deviceCapabilities,
        eq(commands.capabilityId, deviceCapabilities.id),
      )
      .innerJoin(
        capabilityTypes,
        eq(
          deviceCapabilities.capabilityTypeCode,
          capabilityTypes.code,
        ),
      )
      .where(
        and(
          eq(commands.homeId, homeId),
          eq(commands.id, commandId),
        ),
      )
      .limit(1);

    return row ? toRecord(row) : null;
  }

  async applyResult(
    input: ApplyDeviceCommandResultInput,
  ): Promise<boolean> {
    return this.database.transaction(async (transaction) => {
      const [command] = await transaction
        .select({
          id: commands.id,
          homeId: commands.homeId,
          capabilityId: commands.capabilityId,
          desiredValue: commands.desiredValue,
          status: commands.status,
        })
        .from(commands)
        .where(eq(commands.id, input.commandId))
        .limit(1)
        .for("update");

      if (
        !command ||
        (command.status !== "PENDING" && command.status !== "SENT")
      ) {
        // Unknown, duplicated, or already completed result.
        return false;
      }

      const [requestedCapability] = await transaction
        .select({
          deviceId: deviceCapabilities.deviceId,
          capabilityCode: capabilityTypes.code,
        })
        .from(deviceCapabilities)
        .innerJoin(
          capabilityTypes,
          eq(
            deviceCapabilities.capabilityTypeCode,
            capabilityTypes.code,
          ),
        )
        .where(eq(deviceCapabilities.id, command.capabilityId))
        .limit(1);

      if (
        !requestedCapability ||
        requestedCapability.deviceId !== input.deviceId
      ) {
        return false;
      }

      const commandType =
        COMMAND_TYPES_BY_CAPABILITY[requestedCapability.capabilityCode];

      if (!commandType) {
        return false;
      }

      const expectedReportedCapability =
        reportedCapabilityFor(commandType);

      let finalStatus: "ACKNOWLEDGED" | "FAILED" = input.status;
      let finalErrorCode = input.errorCode;
      let finalErrorMessage =
        input.status === "FAILED"
          ? `The device rejected the command: ${input.errorCode ?? "UNKNOWN_ERROR"}.`
          : null;

      if (input.capabilityCode !== expectedReportedCapability) {
        finalStatus = "FAILED";
        finalErrorCode = "RESULT_CAPABILITY_MISMATCH";
        finalErrorMessage =
          "The device reported a capability that does not match the command.";
      }

      if (
        finalStatus === "ACKNOWLEDGED" &&
        !reportedValueMatches(
          commandType,
          command.desiredValue,
          input.reportedValue,
        )
      ) {
        finalStatus = "FAILED";
        finalErrorCode = "REPORTED_VALUE_MISMATCH";
        finalErrorMessage =
          "The device acknowledged a value different from the requested value.";
      }

      let reportedCapabilityId: string | null = null;

      if (finalStatus === "ACKNOWLEDGED") {
        const [reportedCapability] = await transaction
          .select({
            id: deviceCapabilities.id,
          })
          .from(deviceCapabilities)
          .innerJoin(
            capabilityTypes,
            eq(
              deviceCapabilities.capabilityTypeCode,
              capabilityTypes.code,
            ),
          )
          .where(
            and(
              eq(deviceCapabilities.homeId, command.homeId),
              eq(deviceCapabilities.deviceId, input.deviceId),
              eq(capabilityTypes.code, expectedReportedCapability),
              eq(deviceCapabilities.instanceKey, "default"),
              eq(deviceCapabilities.enabled, true),
              isNull(deviceCapabilities.deletedAt),
            ),
          )
          .limit(1);

        if (!reportedCapability) {
          finalStatus = "FAILED";
          finalErrorCode = "REPORTED_CAPABILITY_NOT_FOUND";
          finalErrorMessage =
            "The reported capability is no longer available on the device.";
        } else {
          reportedCapabilityId = reportedCapability.id;
        }
      }

      // If the device replied before the broker PUBACK was handled,
      // record the intermediate SENT transition before its final result.
      if (command.status === "PENDING") {
        await transaction
          .update(commands)
          .set({
            status: "SENT",
            sentAt: input.completedAt,
          })
          .where(
            and(
              eq(commands.id, command.id),
              eq(commands.status, "PENDING"),
            ),
          );

        await transaction
          .insert(commandEvents)
          .values({
            commandId: command.id,
            homeId: command.homeId,
            sequence: 2,
            status: "SENT",
            occurredAt: input.completedAt,
            details: {
              transport: "MQTT",
              inferredFromDeviceResult: true,
            },
          });
      }

      await transaction
        .update(commands)
        .set({
          status: finalStatus,
          completedAt: input.completedAt,
          errorCode: finalErrorCode,
          errorMessage: finalErrorMessage,
        })
        .where(eq(commands.id, command.id));

      await transaction
        .insert(commandEvents)
        .values({
          commandId: command.id,
          homeId: command.homeId,
          sequence: 3,
          status: finalStatus,
          occurredAt: input.completedAt,
          details: {
            deviceId: input.deviceId,
            capabilityCode: input.capabilityCode,
            reportedValue: input.reportedValue,
            errorCode: finalErrorCode,
          },
        });

      if (
        finalStatus === "ACKNOWLEDGED" &&
        reportedCapabilityId !== null
      ) {
        await transaction
          .insert(deviceCapabilityStates)
          .values({
            capabilityId: reportedCapabilityId,
            homeId: command.homeId,
            desiredValue:
              reportedCapabilityId === command.capabilityId
                ? command.desiredValue
                : null,
            reportedValue: input.reportedValue,
            reportedAt: input.completedAt,
            updatedAt: input.completedAt,
          })
          .onConflictDoUpdate({
            target: deviceCapabilityStates.capabilityId,
            set: {
              reportedValue: input.reportedValue,
              reportedAt: input.completedAt,
              updatedAt: input.completedAt,
            },
          });
      }

      return true;
    });
  }
}
