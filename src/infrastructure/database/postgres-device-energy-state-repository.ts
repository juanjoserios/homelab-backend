import {
  and,
  eq,
  isNull,
} from "drizzle-orm";

import {
  capabilityTypes,
  deviceCapabilities,
  deviceCapabilityStates,
} from "../../database/schema/capabilities.js";

import {
  devices,
} from "../../database/schema/devices.js";

type Database = typeof import("../../database/client.js").db;

export async function loadPersistedDeviceEnergy(
  database: Database,
  deviceId: string,
): Promise<number> {
  const records = await database
    .select({
      capabilityId: deviceCapabilities.id,
      dataType: capabilityTypes.dataType,
      unit: capabilityTypes.unit,
      reportedValue: deviceCapabilityStates.reportedValue,
      reportedAt: deviceCapabilityStates.reportedAt,
    })
    .from(deviceCapabilities)
    .innerJoin(
      devices,
      and(
        eq(devices.id, deviceCapabilities.deviceId),
        eq(devices.homeId, deviceCapabilities.homeId),
      ),
    )
    .innerJoin(
      capabilityTypes,
      eq(
        capabilityTypes.code,
        deviceCapabilities.capabilityTypeCode,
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
        eq(devices.id, deviceId),
        eq(devices.deviceKey, "CTRL-HL01"),
        isNull(devices.deletedAt),
        eq(deviceCapabilities.enabled, true),
        isNull(deviceCapabilities.deletedAt),
        eq(capabilityTypes.code, "ELECTRIC_ENERGY"),
      ),
    )
    .limit(2);

  const record = records[0];

  if (records.length !== 1 || !record) {
    throw new Error(
      "Debe existir exactamente una capacidad ELECTRIC_ENERGY activa para CTRL-HL01.",
    );
  }

  if (
    record.dataType !== "NUMBER" ||
    record.unit !== "kWh"
  ) {
    throw new Error(
      "ELECTRIC_ENERGY debe estar definida como NUMBER con unidad kWh.",
    );
  }

  // Capacidad provisionada, pero sin telemetría previa.
  if (
    record.reportedValue === null &&
    record.reportedAt === null
  ) {
    return 0;
  }

  if (
    typeof record.reportedValue !== "number" ||
    !Number.isFinite(record.reportedValue) ||
    record.reportedValue < 0 ||
    record.reportedAt === null
  ) {
    throw new Error(
      "El acumulado ELECTRIC_ENERGY persistido es inválido.",
    );
  }

  return record.reportedValue;
}
