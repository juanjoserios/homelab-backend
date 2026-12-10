import assert from "node:assert/strict";

import {
  resolvePersistedThermostatStartupConfig,
  type PersistedThermostatCapabilityState,
} from "../infrastructure/database/postgres-device-thermostat-startup-config-repository.js";

const reportedAt = new Date("2026-12-09T12:00:00.000Z");

function makeTarget(
  reportedValue: unknown = null,
  timestamp: Date | null = null,
): PersistedThermostatCapabilityState {
  return {
    capabilityTypeCode: "TARGET_TEMPERATURE",
    dataType: "NUMBER",
    unit: "°C",
    isControllable: true,
    reportedValue,
    reportedAt: timestamp,
  };
}

function makeMode(
  reportedValue: unknown = null,
  timestamp: Date | null = null,
): PersistedThermostatCapabilityState {
  return {
    capabilityTypeCode: "THERMOSTAT_MODE",
    dataType: "STRING",
    unit: null,
    isControllable: true,
    reportedValue,
    reportedAt: timestamp,
  };
}

function verify(
  description: string,
  callback: () => void,
): void {
  callback();
  console.log(`[PASS] ${description}`);
}

console.log("===== THERMOSTAT STARTUP CONFIG VERIFICATION =====");

verify("Defaults used when neither capability has a report", () => {
  assert.deepEqual(
    resolvePersistedThermostatStartupConfig([
      makeTarget(),
      makeMode(),
    ]),
    {
      targetTemperatureC: 24,
      mode: "AUTO",
    },
  );
});

verify("Confirmed AUTO configuration restored", () => {
  assert.deepEqual(
    resolvePersistedThermostatStartupConfig([
      makeTarget(21, reportedAt),
      makeMode("AUTO", reportedAt),
    ]),
    {
      targetTemperatureC: 21,
      mode: "AUTO",
    },
  );
});

verify("Confirmed MANUAL configuration restored", () => {
  assert.deepEqual(
    resolvePersistedThermostatStartupConfig([
      makeTarget(23.5, reportedAt),
      makeMode("MANUAL", reportedAt),
    ]),
    {
      targetTemperatureC: 23.5,
      mode: "MANUAL",
    },
  );
});

verify("Lower valid temperature boundary accepted", () => {
  assert.equal(
    resolvePersistedThermostatStartupConfig([
      makeTarget(-39, reportedAt),
      makeMode("AUTO", reportedAt),
    ]).targetTemperatureC,
    -39,
  );
});

verify("Upper valid temperature boundary accepted", () => {
  assert.equal(
    resolvePersistedThermostatStartupConfig([
      makeTarget(124, reportedAt),
      makeMode("AUTO", reportedAt),
    ]).targetTemperatureC,
    124,
  );
});

verify("Partially reported configuration rejected", () => {
  assert.throws(
    () => resolvePersistedThermostatStartupConfig([
      makeTarget(21, reportedAt),
      makeMode(),
    ]),
    /configuración persistida.*incompleta/,
  );
});

verify("Reported value without timestamp rejected", () => {
  assert.throws(
    () => resolvePersistedThermostatStartupConfig([
      makeTarget(21, null),
      makeMode("AUTO", reportedAt),
    ]),
    /reported_value y reported_at/,
  );
});

verify("Timestamp without reported value rejected", () => {
  assert.throws(
    () => resolvePersistedThermostatStartupConfig([
      makeTarget(null, reportedAt),
      makeMode("AUTO", reportedAt),
    ]),
    /reported_value y reported_at/,
  );
});

verify("Temperature below supported range rejected", () => {
  assert.throws(
    () => resolvePersistedThermostatStartupConfig([
      makeTarget(-39.1, reportedAt),
      makeMode("AUTO", reportedAt),
    ]),
    /entre -39 y 124/,
  );
});

verify("Temperature above supported range rejected", () => {
  assert.throws(
    () => resolvePersistedThermostatStartupConfig([
      makeTarget(124.1, reportedAt),
      makeMode("AUTO", reportedAt),
    ]),
    /entre -39 y 124/,
  );
});

verify("Non-numeric temperature rejected", () => {
  assert.throws(
    () => resolvePersistedThermostatStartupConfig([
      makeTarget("21", reportedAt),
      makeMode("AUTO", reportedAt),
    ]),
    /entre -39 y 124/,
  );
});

verify("Invalid thermostat mode rejected", () => {
  assert.throws(
    () => resolvePersistedThermostatStartupConfig([
      makeTarget(21, reportedAt),
      makeMode("COOL", reportedAt),
    ]),
    /debe ser AUTO o MANUAL/,
  );
});

verify("Missing capability rejected", () => {
  assert.throws(
    () => resolvePersistedThermostatStartupConfig([
      makeTarget(),
    ]),
    /exactamente dos capacidades/,
  );
});

verify("Duplicate capability rejected", () => {
  assert.throws(
    () => resolvePersistedThermostatStartupConfig([
      makeTarget(),
      makeTarget(),
    ]),
    /exactamente una capacidad activa TARGET_TEMPERATURE/,
  );
});

verify("Incorrect temperature unit rejected", () => {
  assert.throws(
    () => resolvePersistedThermostatStartupConfig([
      {
        ...makeTarget(21, reportedAt),
        unit: "F",
      },
      makeMode("AUTO", reportedAt),
    ]),
    /no coincide con el contrato/,
  );
});

verify("Non-controllable capability rejected", () => {
  assert.throws(
    () => resolvePersistedThermostatStartupConfig([
      {
        ...makeTarget(21, reportedAt),
        isControllable: false,
      },
      makeMode("AUTO", reportedAt),
    ]),
    /no coincide con el contrato/,
  );
});

console.log("===== ALL STARTUP CONFIG CHECKS PASSED =====");
