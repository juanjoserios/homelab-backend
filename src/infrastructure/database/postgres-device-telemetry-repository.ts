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
  measurements,
} from "../../database/schema/measurements.js";

import {
  deviceTelemetryMessages,
} from "../../database/schema/device-telemetry-messages.js";

import {
  DeviceTelemetryIngestionError,
} from "../../application/devices/device-telemetry-ingestion-service.js";

import type {
  DeviceTelemetryRepository,
  PersistDeviceTelemetryInput,
  PersistDeviceTelemetryResult,
} from "../../application/ports/device-telemetry-repository.js";

interface CapabilityRecord {
  id: string;
  capabilityCode: string;
  instanceKey: string;
  dataType: string;
}

function valueColumns(
  dataType: string,
  value: unknown,
): {
  valueNumeric: string | null;
  valueBoolean: boolean | null;
  valueText: string | null;
  valueJson: unknown;
} {
  const empty = {
    valueNumeric: null,
    valueBoolean: null,
    valueText: null,
    valueJson: null,
  };

  switch (dataType) {
    case "NUMBER":
      if (typeof value !== "number" || !Number.isFinite(value)) {
        throw new DeviceTelemetryIngestionError(
          "A NUMBER capability requires a finite numeric value.",
          "VALUE_TYPE_MISMATCH",
        );
      }

      return {
        ...empty,
        valueNumeric: String(value),
      };

    case "BOOLEAN":
      if (typeof value !== "boolean") {
        throw new DeviceTelemetryIngestionError(
          "A BOOLEAN capability requires a boolean value.",
          "VALUE_TYPE_MISMATCH",
        );
      }

      return {
        ...empty,
        valueBoolean: value,
      };

    case "STRING":
      if (typeof value !== "string") {
        throw new DeviceTelemetryIngestionError(
          "A STRING capability requires a string value.",
          "VALUE_TYPE_MISMATCH",
        );
      }

      return {
        ...empty,
        valueText: value,
      };

    case "JSON":
      return {
        ...empty,
        valueJson: value,
      };

    default:
      throw new Error(
        `Unsupported capability data type: ${dataType}`,
      );
  }
}

const capabilityKey = (
  capabilityCode: string,
  instanceKey: string,
): string => `${capabilityCode}\u0000${instanceKey}`;

export class PostgresDeviceTelemetryRepository
  implements DeviceTelemetryRepository
{
  constructor(
    private readonly database: typeof db = db,
  ) {}

  async persist(
    input: PersistDeviceTelemetryInput,
  ): Promise<PersistDeviceTelemetryResult> {
    return this.database.transaction(async (transaction) => {
      const [device] = await transaction
        .select({
          id: devices.id,
          homeId: devices.homeId,
          currentSpaceId: devices.currentSpaceId,
          telemetrySource: devices.telemetrySource,
        })
        .from(devices)
        .where(
          and(
            eq(devices.id, input.deviceId),
            isNull(devices.deletedAt),
          ),
        )
        .limit(1)
        .for("update");

      if (!device) {
        throw new DeviceTelemetryIngestionError(
          "The device does not exist or has been deleted.",
          "DEVICE_NOT_FOUND",
        );
      }

      const capabilityCodes = [
        ...new Set(
          input.measurements.map(
            (measurement) => measurement.capabilityCode,
          ),
        ),
      ];

      const capabilityRows = await transaction
        .select({
          id: deviceCapabilities.id,
          capabilityCode: capabilityTypes.code,
          instanceKey: deviceCapabilities.instanceKey,
          dataType: capabilityTypes.dataType,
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
            eq(deviceCapabilities.homeId, device.homeId),
            eq(deviceCapabilities.deviceId, device.id),
            eq(deviceCapabilities.enabled, true),
            isNull(deviceCapabilities.deletedAt),
            inArray(capabilityTypes.code, capabilityCodes),
          ),
        );

      const capabilityMap = new Map<string, CapabilityRecord>();

      for (const capability of capabilityRows) {
        capabilityMap.set(
          capabilityKey(
            capability.capabilityCode,
            capability.instanceKey,
          ),
          capability,
        );
      }

      const resolvedMeasurements = input.measurements.map(
        (measurement) => {
          const capability = capabilityMap.get(
            capabilityKey(
              measurement.capabilityCode,
              measurement.instanceKey,
            ),
          );

          if (!capability) {
            throw new DeviceTelemetryIngestionError(
              `Capability ${measurement.capabilityCode}/${measurement.instanceKey} is not enabled on the device.`,
              "CAPABILITY_NOT_FOUND",
            );
          }

          const columns = valueColumns(
            capability.dataType,
            measurement.value,
          );

          return {
            capability,
            measurement,
            columns,
          };
        },
      );

      if (input.protocolVersion === 2) {
        if (!input.messageId || !input.payloadHash) {
          throw new Error(
            "Protocol v2 telemetry requires messageId and payloadHash.",
          );
        }

        const [insertedReceipt] = await transaction
          .insert(deviceTelemetryMessages)
          .values({
            homeId: device.homeId,
            deviceId: device.id,
            messageId: input.messageId,
            payloadHash: input.payloadHash,
            protocolVersion: 2,
            measuredAt: input.measuredAt,
            receivedAt: input.receivedAt,
            measurementCount: resolvedMeasurements.length,
          })
          .onConflictDoNothing({
            target: [
              deviceTelemetryMessages.deviceId,
              deviceTelemetryMessages.messageId,
            ],
          })
          .returning({
            id: deviceTelemetryMessages.id,
          });

        if (!insertedReceipt) {
          const [existingReceipt] = await transaction
            .select({
              payloadHash: deviceTelemetryMessages.payloadHash,
            })
            .from(deviceTelemetryMessages)
            .where(
              and(
                eq(deviceTelemetryMessages.deviceId, device.id),
                eq(deviceTelemetryMessages.messageId, input.messageId),
              ),
            )
            .limit(1);

          if (!existingReceipt) {
            throw new Error(
              "Telemetry receipt conflict occurred but the existing receipt could not be found.",
            );
          }

          if (existingReceipt.payloadHash !== input.payloadHash) {
            throw new DeviceTelemetryIngestionError(
              "A messageId was reused with a different telemetry payload.",
              "MESSAGE_ID_CONFLICT",
            );
          }

          return {
            deviceId: device.id,
            homeId: device.homeId,
            measurementCount: 0,
            duplicate: true,
          };
        }
      }

      for (const item of resolvedMeasurements) {
        await transaction
          .insert(measurements)
          .values({
            homeId: device.homeId,
            capabilityId: item.capability.id,
            spaceIdAtMeasurement: device.currentSpaceId,
            valueNumeric: item.columns.valueNumeric,
            valueBoolean: item.columns.valueBoolean,
            valueText: item.columns.valueText,
            valueJson: item.columns.valueJson,
            measuredAt: input.measuredAt,
            receivedAt: input.receivedAt,
            source: device.telemetrySource,
            quality: "VALID",
          });

        await transaction
          .insert(deviceCapabilityStates)
          .values({
            capabilityId: item.capability.id,
            homeId: device.homeId,
            reportedValue: item.measurement.value,
            reportedAt: input.measuredAt,
            updatedAt: input.receivedAt,
          })
          .onConflictDoUpdate({
            target: deviceCapabilityStates.capabilityId,
            set: {
              reportedValue: item.measurement.value,
              reportedAt: input.measuredAt,
              updatedAt: input.receivedAt,
            },
          });
      }

      await transaction
        .update(devices)
        .set({
          status: "ONLINE",
          lastSeenAt: input.receivedAt,
          updatedAt: input.receivedAt,
        })
        .where(eq(devices.id, device.id));

      return {
        deviceId: device.id,
        homeId: device.homeId,
        measurementCount: resolvedMeasurements.length,
        duplicate: false,
      };
    });
  }
}
