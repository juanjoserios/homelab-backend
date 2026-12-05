import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import { env } from "../config/env.js";
import { db, pool } from "../database/client.js";

import {
  DeviceTelemetryIngestionError,
  DeviceTelemetryIngestionService,
} from "../application/devices/device-telemetry-ingestion-service.js";

import {
  PostgresDeviceTelemetryRepository,
} from "../infrastructure/database/postgres-device-telemetry-repository.js";

const homeId = randomUUID();
const spaceId = randomUUID();
const deviceId = randomUUID();
const temperatureId = randomUUID();
const humidityId = randomUUID();

const now = new Date("2026-12-05T16:00:00.000Z");

let homeCreated = false;

const service = new DeviceTelemetryIngestionService(
  new PostgresDeviceTelemetryRepository(db),
  () => new Date(now),
);

const expectIngestionError = async (
  operation: () => Promise<unknown>,
  code: DeviceTelemetryIngestionError["code"],
): Promise<void> => {
  await assert.rejects(
    operation,
    (error: unknown) =>
      error instanceof DeviceTelemetryIngestionError &&
      error.code === code,
  );
};

const countMeasurements = async (): Promise<number> => {
  const result = await pool.query<{ count: string }>(
    "SELECT COUNT(*)::text AS count FROM measurements WHERE home_id = $1",
    [homeId],
  );

  return Number(result.rows[0]?.count ?? "0");
};

const cleanup = async (): Promise<void> => {
  if (!homeCreated) {
    return;
  }

  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    await client.query(
      "DELETE FROM device_telemetry_messages WHERE home_id = $1",
      [homeId],
    );

    await client.query(
      "DELETE FROM measurements WHERE home_id = $1",
      [homeId],
    );

    await client.query(
      "DELETE FROM device_capability_states WHERE home_id = $1",
      [homeId],
    );

    await client.query(
      "DELETE FROM command_events WHERE home_id = $1",
      [homeId],
    );

    await client.query(
      "DELETE FROM commands WHERE home_id = $1",
      [homeId],
    );

    await client.query(
      "DELETE FROM device_credentials WHERE home_id = $1",
      [homeId],
    );

    await client.query(
      "DELETE FROM device_capabilities WHERE home_id = $1",
      [homeId],
    );

    await client.query(
      "DELETE FROM devices WHERE home_id = $1",
      [homeId],
    );

    await client.query(
      "DELETE FROM spaces WHERE home_id = $1",
      [homeId],
    );

    await client.query(
      "DELETE FROM homes WHERE id = $1",
      [homeId],
    );

    await client.query("COMMIT");
    console.log("[CLEANUP] Telemetry fixtures removed.");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
};

const run = async (): Promise<void> => {
  if (env.DATABASE_NAME !== "homelab_migration_test") {
    throw new Error(
      `Unsafe database selected: ${env.DATABASE_NAME}. ` +
      "Only homelab_migration_test is allowed.",
    );
  }

  console.log("===== DEVICE TELEMETRY INGESTION VERIFICATION =====");
  console.log(`Database: ${env.DATABASE_NAME}`);

  try {
    await pool.query(
      `INSERT INTO homes (id, name, timezone)
       VALUES ($1, $2, $3)`,
      [
        homeId,
        `Telemetry Test ${homeId.slice(0, 8)}`,
        "America/Argentina/Cordoba",
      ],
    );

    homeCreated = true;

    await pool.query(
      `INSERT INTO spaces (id, home_id, name)
       VALUES ($1, $2, $3)`,
      [spaceId, homeId, "Laboratory"],
    );

    await pool.query(
      `INSERT INTO devices
         (id, home_id, current_space_id, device_key, name, status)
       VALUES ($1, $2, $3, $4, $5, 'OFFLINE')`,
      [
        deviceId,
        homeId,
        spaceId,
        `TELEMETRY-${deviceId}`,
        "Telemetry Test Device",
      ],
    );

    await pool.query(
      `INSERT INTO device_capabilities
         (id, home_id, device_id, capability_type_code, instance_key)
       VALUES
         ($1, $2, $3, 'TEMPERATURE', 'default'),
         ($4, $2, $3, 'HUMIDITY', 'default')`,
      [
        temperatureId,
        homeId,
        deviceId,
        humidityId,
      ],
    );

    await pool.query(
      `INSERT INTO device_capability_states
         (capability_id, home_id, desired_value)
       VALUES ($1, $2, $3::jsonb)`,
      [
        temperatureId,
        homeId,
        JSON.stringify(24),
      ],
    );

    console.log("[PASS] Test home, space, device, and capabilities created.");

    const result = await service.ingest({
      deviceId,
      measurements: [
        {
          capabilityCode: "TEMPERATURE",
          instanceKey: "default",
          value: 22.5,
        },
        {
          capabilityCode: "HUMIDITY",
          instanceKey: "default",
          value: 45,
        },
      ],
    });

    assert.equal(result.homeId, homeId);
    assert.equal(result.deviceId, deviceId);
    assert.equal(result.measurementCount, 2);
    assert.equal(result.measuredAt.getTime(), now.getTime());
    assert.equal(result.receivedAt.getTime(), now.getTime());

    console.log("[PASS] Telemetry persisted with reception-time fallback.");

    const persisted = await pool.query<{
      capability_id: string;
      value_numeric: string | null;
      source: string;
      quality: string;
      space_id_at_measurement: string | null;
      measured_at: Date;
      received_at: Date;
    }>(
      `SELECT
         capability_id,
         value_numeric,
         source,
         quality,
         space_id_at_measurement,
         measured_at,
         received_at
       FROM measurements
       WHERE home_id = $1`,
      [homeId],
    );

    assert.equal(persisted.rowCount, 2);

    const temperature = persisted.rows.find(
      (row) => row.capability_id === temperatureId,
    );

    const humidity = persisted.rows.find(
      (row) => row.capability_id === humidityId,
    );

    assert.ok(temperature);
    assert.ok(humidity);

    assert.equal(temperature.value_numeric, "22.500000");
    assert.equal(humidity.value_numeric, "45.000000");

    for (const measurement of persisted.rows) {
      assert.equal(measurement.source, "PHYSICAL");
      assert.equal(measurement.quality, "VALID");
      assert.equal(measurement.space_id_at_measurement, spaceId);
      assert.equal(measurement.measured_at.getTime(), now.getTime());
      assert.equal(measurement.received_at.getTime(), now.getTime());
    }

    console.log("[PASS] Numeric measurements, source, quality, and space persisted.");

    const states = await pool.query<{
      capability_id: string;
      desired_value: unknown;
      reported_value: unknown;
      reported_at: Date | null;
    }>(
      `SELECT
         capability_id,
         desired_value,
         reported_value,
         reported_at
       FROM device_capability_states
       WHERE home_id = $1`,
      [homeId],
    );

    const temperatureState = states.rows.find(
      (row) => row.capability_id === temperatureId,
    );

    const humidityState = states.rows.find(
      (row) => row.capability_id === humidityId,
    );

    assert.ok(temperatureState);
    assert.ok(humidityState);

    assert.equal(temperatureState.desired_value, 24);
    assert.equal(temperatureState.reported_value, 22.5);
    assert.equal(humidityState.reported_value, 45);

    assert.equal(temperatureState.reported_at?.getTime(), now.getTime());
    assert.equal(humidityState.reported_at?.getTime(), now.getTime());

    console.log("[PASS] Reported states updated; desired value preserved.");

    const deviceState = await pool.query<{
      status: string;
      last_seen_at: Date | null;
    }>(
      `SELECT status, last_seen_at
       FROM devices
       WHERE id = $1`,
      [deviceId],
    );

    assert.equal(deviceState.rows[0]?.status, "ONLINE");
    assert.equal(
      deviceState.rows[0]?.last_seen_at?.getTime(),
      now.getTime(),
    );

    console.log("[PASS] Device marked ONLINE with last_seen_at.");

    await expectIngestionError(
      () => service.ingest({
        deviceId,
        measurements: [
          {
            capabilityCode: "TEMPERATURE",
            instanceKey: "default",
            value: 23,
          },
          {
            capabilityCode: "HUMIDITY",
            instanceKey: "default",
            value: "forty-five",
          },
        ],
      }),
      "VALUE_TYPE_MISMATCH",
    );

    assert.equal(await countMeasurements(), 2);
    console.log("[PASS] Type mismatch rejected without partial persistence.");

    await expectIngestionError(
      () => service.ingest({
        deviceId,
        measurements: [
          {
            capabilityCode: "CO2_CONCENTRATION",
            instanceKey: "default",
            value: 600,
          },
        ],
      }),
      "CAPABILITY_NOT_FOUND",
    );

    assert.equal(await countMeasurements(), 2);
    console.log("[PASS] Unconfigured capability rejected.");

    await expectIngestionError(
      () => service.ingest({
        deviceId: randomUUID(),
        measurements: [
          {
            capabilityCode: "TEMPERATURE",
            instanceKey: "default",
            value: 22,
          },
        ],
      }),
      "DEVICE_NOT_FOUND",
    );

    assert.equal(await countMeasurements(), 2);
    console.log("[PASS] Unknown device rejected.");

    const messageId = randomUUID();
    const payloadHash = "a".repeat(64);

    const v2Input = {
      deviceId,
      protocolVersion: 2 as const,
      messageId,
      payloadHash,
      measurements: [
        {
          capabilityCode: "TEMPERATURE",
          instanceKey: "default",
          value: 23.75,
        },
      ],
    };

    const firstV2 = await service.ingest(v2Input);

    assert.equal(firstV2.duplicate, false);
    assert.equal(firstV2.measurementCount, 1);
    assert.equal(await countMeasurements(), 3);

    console.log("[PASS] First v2 message persisted with receipt.");

    const duplicateV2 = await service.ingest(v2Input);

    assert.equal(duplicateV2.duplicate, true);
    assert.equal(duplicateV2.measurementCount, 0);
    assert.equal(await countMeasurements(), 3);

    console.log("[PASS] Identical v2 message ignored without duplicate measurements.");

    await expectIngestionError(
      () => service.ingest({
        ...v2Input,
        payloadHash: "b".repeat(64),
      }),
      "MESSAGE_ID_CONFLICT",
    );

    assert.equal(await countMeasurements(), 3);

    console.log("[PASS] Reused messageId with different payload hash rejected.");

    const receipts = await pool.query<{
      message_id: string;
      payload_hash: string;
      measurement_count: number;
    }>(
      `SELECT message_id, payload_hash, measurement_count
       FROM device_telemetry_messages
       WHERE home_id = $1`,
      [homeId],
    );

    assert.equal(receipts.rowCount, 1);
    assert.equal(receipts.rows[0]?.message_id, messageId);
    assert.equal(receipts.rows[0]?.payload_hash, payloadHash);
    assert.equal(receipts.rows[0]?.measurement_count, 1);

    console.log("[PASS] Exactly one v2 receipt persisted with the expected hash.");

    console.log("===== ALL TELEMETRY INGESTION CHECKS PASSED =====");
  } finally {
    await cleanup();
    await pool.end();
  }
};

run().catch((error: unknown) => {
  console.error("Telemetry ingestion verification failed:", error);
  process.exitCode = 1;
});
