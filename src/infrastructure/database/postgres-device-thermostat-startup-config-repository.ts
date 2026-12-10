import {
  and,
  eq,
  inArray,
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

export type ThermostatStartupMode = "AUTO" | "MANUAL";

export type ThermostatStartupConfig = {
  targetTemperatureC: number;
  mode: ThermostatStartupMode;
};

export type PersistedThermostatCapabilityState = {
  capabilityTypeCode: string;
  dataType: string;
  unit: string | null;
  isControllable: boolean;
  reportedValue: unknown;
  reportedAt: Date | null;
};

const DEFAULT_STARTUP_CONFIG: ThermostatStartupConfig = {
  targetTemperatureC: 24,
  mode: "AUTO",
};

const MIN_TARGET_TEMPERATURE_C = -39;
const MAX_TARGET_TEMPERATURE_C = 124;

function getExactlyOneCapability(
  records: readonly PersistedThermostatCapabilityState[],
  capabilityCode: string,
): PersistedThermostatCapabilityState {
  const matches = records.filter(
    (record) => record.capabilityTypeCode === capabilityCode,
  );

  if (matches.length !== 1) {
    throw new Error(
      `Debe existir exactamente una capacidad activa ${capabilityCode} para CTRL-HL01.`,
    );
  }

  const record = matches[0];

  if (!record) {
    throw new Error(
      `No se pudo recuperar la capacidad ${capabilityCode}.`,
    );
  }

  return record;
}

function assertCapabilityDefinition(
  record: PersistedThermostatCapabilityState,
  expectedDataType: string,
  expectedUnit: string | null,
): void {
  if (
    record.dataType !== expectedDataType ||
    record.unit !== expectedUnit ||
    record.isControllable !== true
  ) {
    throw new Error(
      `La definición de ${record.capabilityTypeCode} no coincide con el contrato del termostato.`,
    );
  }
}

function isUnreported(
  record: PersistedThermostatCapabilityState,
): boolean {
  return record.reportedValue === null &&
    record.reportedAt === null;
}

function assertConsistentReport(
  record: PersistedThermostatCapabilityState,
): void {
  const hasValue = record.reportedValue !== null;
  const hasTimestamp = record.reportedAt !== null;

  if (hasValue !== hasTimestamp) {
    throw new Error(
      `El estado reportado de ${record.capabilityTypeCode} es inconsistente: reported_value y reported_at deben existir juntos.`,
    );
  }
}

/**
 * Resolves the initial thermostat configuration using only confirmed
 * reported values. Desired values are deliberately excluded.
 *
 * Both capabilities must either have no report or have valid reports.
 * A partially reported configuration is rejected.
 */
export function resolvePersistedThermostatStartupConfig(
  records: readonly PersistedThermostatCapabilityState[],
): ThermostatStartupConfig {
  if (records.length !== 2) {
    throw new Error(
      "Deben existir exactamente dos capacidades de configuración activas para CTRL-HL01.",
    );
  }

  const target = getExactlyOneCapability(
    records,
    "TARGET_TEMPERATURE",
  );

  const mode = getExactlyOneCapability(
    records,
    "THERMOSTAT_MODE",
  );

  assertCapabilityDefinition(target, "NUMBER", "°C");
  assertCapabilityDefinition(mode, "STRING", null);

  assertConsistentReport(target);
  assertConsistentReport(mode);

  const targetUnreported = isUnreported(target);
  const modeUnreported = isUnreported(mode);

  if (targetUnreported && modeUnreported) {
    return { ...DEFAULT_STARTUP_CONFIG };
  }

  if (targetUnreported !== modeUnreported) {
    throw new Error(
      "La configuración persistida del termostato está incompleta: TARGET_TEMPERATURE y THERMOSTAT_MODE deben tener ambos un reporte confirmado.",
    );
  }

  if (
    typeof target.reportedValue !== "number" ||
    !Number.isFinite(target.reportedValue) ||
    target.reportedValue < MIN_TARGET_TEMPERATURE_C ||
    target.reportedValue > MAX_TARGET_TEMPERATURE_C
  ) {
    throw new Error(
      `TARGET_TEMPERATURE reportado debe ser un número finito entre ${MIN_TARGET_TEMPERATURE_C} y ${MAX_TARGET_TEMPERATURE_C} °C.`,
    );
  }

  if (
    mode.reportedValue !== "AUTO" &&
    mode.reportedValue !== "MANUAL"
  ) {
    throw new Error(
      "THERMOSTAT_MODE reportado debe ser AUTO o MANUAL.",
    );
  }

  return {
    targetTemperatureC: target.reportedValue,
    mode: mode.reportedValue,
  };
}

export async function loadPersistedThermostatStartupConfig(
  database: Database,
  deviceId: string,
): Promise<ThermostatStartupConfig> {
  const records = await database
    .select({
      capabilityTypeCode: deviceCapabilities.capabilityTypeCode,
      dataType: capabilityTypes.dataType,
      unit: capabilityTypes.unit,
      isControllable: capabilityTypes.isControllable,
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
        inArray(capabilityTypes.code, [
          "TARGET_TEMPERATURE",
          "THERMOSTAT_MODE",
        ]),
      ),
    )
    .limit(3);

  return resolvePersistedThermostatStartupConfig(records);
}
