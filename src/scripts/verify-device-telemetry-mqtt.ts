import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import Fastify from "fastify";
import { connect, type MqttClient } from "mqtt";

import { env } from "../config/env.js";
import { db, pool } from "../database/client.js";

import {
  createMqttConnections,
} from "../messaging/mqtt/connections.js";

import {
  deviceTelemetryTopic,
} from "../messaging/mqtt/device-topics.js";

import {
  DeviceProvisioningError,
  DeviceProvisioningService,
} from "../application/devices/device-provisioning-service.js";

import {
  PostgresDeviceCredentialRepository,
} from "../infrastructure/database/postgres-device-credential-repository.js";

import {
  MosquittoDeviceIdentityProvisioner,
} from "../infrastructure/messaging/mosquitto-device-identity-provisioner.js";

import {
  DeviceTelemetryIngestionService,
} from "../application/devices/device-telemetry-ingestion-service.js";

import {
  PostgresDeviceTelemetryRepository,
} from "../infrastructure/database/postgres-device-telemetry-repository.js";

import {
  DeviceTelemetryMqttConsumer,
} from "../infrastructure/messaging/device-telemetry-mqtt-consumer.js";

const homeId = randomUUID();
const spaceId = randomUUID();
const deviceId = randomUUID();
const otherDeviceId = randomUUID();

let homeCreated = false;
let credentialId: string | undefined;
let connections: ReturnType<typeof createMqttConnections> | undefined;
let consumer: DeviceTelemetryMqttConsumer | undefined;
let deviceClient: MqttClient | undefined;

const loggerOwner = Fastify({
  logger: {
    level: "silent",
  },
});

const delay = (milliseconds: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, milliseconds));

const waitForConnection = async (
  client: MqttClient,
  identity: string,
): Promise<void> => {
  if (client.connected) {
    return;
  }

  await new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => {
      cleanup();
      reject(new Error(`MQTT connection timeout: ${identity}`));
    }, 15_000);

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
      client.removeListener("connect", onConnect);
      client.removeListener("error", onError);
    };

    client.once("connect", onConnect);
    client.once("error", onError);

    if (client.connected) {
      cleanup();
      resolve();
    }
  });
};

const waitUntil = async (
  condition: () => boolean,
  description: string,
): Promise<void> => {
  const deadline = Date.now() + 10_000;

  while (Date.now() < deadline) {
    if (condition()) {
      return;
    }

    await delay(100);
  }

  throw new Error(`Timeout waiting for: ${description}`);
};

const countMeasurements = async (): Promise<number> => {
  const result = await pool.query<{ count: string }>(
    "SELECT COUNT(*)::text AS count FROM measurements WHERE home_id = $1",
    [homeId],
  );

  return Number(result.rows[0]?.count ?? "0");
};

const createFixtures = async (): Promise<void> => {
  await pool.query(
    `INSERT INTO homes (id, name, timezone)
     VALUES ($1, $2, $3)`,
    [
      homeId,
      `MQTT Telemetry ${homeId.slice(0, 8)}`,
      "America/Argentina/Cordoba",
    ],
  );

  homeCreated = true;

  await pool.query(
    `INSERT INTO spaces (id, home_id, name)
     VALUES ($1, $2, $3)`,
    [spaceId, homeId, "MQTT Laboratory"],
  );

  await pool.query(
    `INSERT INTO devices
       (id, home_id, current_space_id, device_key, name, status, telemetry_source)
     VALUES ($1, $2, $3, $4, $5, 'OFFLINE', 'SIMULATED')`,
    [
      deviceId,
      homeId,
      spaceId,
      `MQTT-${deviceId}`,
      "MQTT Telemetry Test Device",
    ],
  );

  await pool.query(
    `INSERT INTO device_capabilities
       (home_id, device_id, capability_type_code, instance_key)
     VALUES
       ($1, $2, 'TEMPERATURE', 'default'),
       ($1, $2, 'HUMIDITY', 'default'),
       ($1, $2, 'TEMPERATURE_VALID', 'default'),
       ($1, $2, 'HUMIDITY_VALID', 'default'),
       ($1, $2, 'SENSOR_COMMUNICATION_AVAILABLE', 'default'),
       ($1, $2, 'ACTUATOR_FAULT', 'default')`,
    [homeId, deviceId],
  );

  console.log("[PASS] Temporary home, device, and capabilities created.");
};

const cleanupDatabase = async (): Promise<void> => {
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

    console.log("[CLEANUP] Temporary PostgreSQL fixtures removed.");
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

  console.log("===== DEVICE TELEMETRY MQTT VERIFICATION =====");
  console.log(`Database: ${env.DATABASE_NAME}`);

  try {
    await createFixtures();

    connections = createMqttConnections(loggerOwner.log, {
      manualBackendConnect: true,
    });

    await waitForConnection(
      connections.provisioner,
      "provisioner",
    );

    assert.equal(
      connections.backend.connected,
      false,
      "Backend must remain disconnected until the consumer starts.",
    );

    console.log("[PASS] Provisioner connected.");
    console.log("[PASS] Backend connection deferred until consumer startup.");

    const identityProvisioner =
      new MosquittoDeviceIdentityProvisioner(
        connections.dynamicSecurity,
      );

    const provisioningService = new DeviceProvisioningService(
      new PostgresDeviceCredentialRepository(db),
      identityProvisioner,
    );

    let credential: Awaited<
      ReturnType<DeviceProvisioningService["provision"]>
    >;

    try {
      credential = await provisioningService.provision({
        homeId,
        deviceId,
        name: "MQTT Telemetry Integration Credential",
      });
    } catch (error) {
      if (error instanceof DeviceProvisioningError) {
        credentialId = error.credentialId;
      }

      throw error;
    }

    credentialId = credential.credentialId;

    console.log("[PASS] Device credential provisioned in Mosquitto.");

    consumer = new DeviceTelemetryMqttConsumer(
      connections.backend,
      new DeviceTelemetryIngestionService(
        new PostgresDeviceTelemetryRepository(db),
      ),
      loggerOwner.log,
      true,
    );

    await consumer.start();

    assert.equal(consumer.isSubscribed(), true);
    assert.equal(connections.backend.connected, true);

    console.log("[PASS] Backend connected after consumer initialization.");
    console.log("[PASS] Backend subscribed to device telemetry.");

    deviceClient = connect({
      host: env.MQTT_HOST,
      port: env.MQTT_PORT,
      protocol: "mqtt",
      protocolVersion: 5,
      clientId: credential.mqttClientId,
      username: credential.mqttUsername,
      password: credential.mqttPassword,
      clean: true,
      keepalive: 30,
      connectTimeout: env.MQTT_CONNECT_TIMEOUT_MS,
      reconnectPeriod: 0,
    });

    deviceClient.on("error", (error) => {
      loggerOwner.log.error(
        { err: error },
        "Temporary MQTT device error",
      );
    });

    await waitForConnection(deviceClient, "temporary-device");

    console.log("[PASS] Provisioned device authenticated to Mosquitto.");

    const topic = deviceTelemetryTopic(deviceId);

    const baselineMetrics = consumer.getMetrics();

    await deviceClient.publishAsync(
      topic,
      JSON.stringify({
        protocolVersion: 1,
        deviceId,
        measurements: [
          {
            capabilityCode: "TEMPERATURE",
            value: 21.75,
          },
          {
            capabilityCode: "HUMIDITY",
            value: 48,
          },
        ],
      }),
      { qos: 1 },
    );

    await waitUntil(
      () =>
        consumer!.getMetrics().persistedMessages ===
        baselineMetrics.persistedMessages + 1,
      "valid telemetry persistence",
    );

    assert.equal(await countMeasurements(), 2);

    console.log("[PASS] Real MQTT telemetry persisted in PostgreSQL.");

    const persisted = await pool.query<{
      capability_code: string;
      value_numeric: string;
      source: string;
      quality: string;
    }>(
      `SELECT
         ct.code AS capability_code,
         m.value_numeric,
         m.source,
         m.quality
       FROM measurements m
       INNER JOIN device_capabilities dc
         ON dc.home_id = m.home_id
        AND dc.id = m.capability_id
       INNER JOIN capability_types ct
         ON ct.code = dc.capability_type_code
       WHERE m.home_id = $1
       ORDER BY ct.code`,
      [homeId],
    );

    assert.equal(persisted.rowCount, 2);

    const temperature = persisted.rows.find(
      (row) => row.capability_code === "TEMPERATURE",
    );

    const humidity = persisted.rows.find(
      (row) => row.capability_code === "HUMIDITY",
    );

    assert.equal(temperature?.value_numeric, "21.750000");
    assert.equal(humidity?.value_numeric, "48.000000");

    assert.ok(
      persisted.rows.every(
        (row) =>
          row.source === "SIMULATED" &&
          row.quality === "VALID",
      ),
    );

    console.log("[PASS] Temperature, humidity, source, and quality verified.");

    const v2MessageId = randomUUID();

    const v2Payload = JSON.stringify({
      protocolVersion: 2,
      messageId: v2MessageId,
      deviceId,
      measurements: [
        {
          capabilityCode: "TEMPERATURE",
          value: 22.25,
        },
        {
          capabilityCode: "TEMPERATURE_VALID",
          value: true,
        },
        {
          capabilityCode: "HUMIDITY_VALID",
          value: false,
        },
        {
          capabilityCode: "SENSOR_COMMUNICATION_AVAILABLE",
          value: true,
        },
        {
          capabilityCode: "ACTUATOR_FAULT",
          value: false,
        },
      ],
    });

    const v2PersistedBaseline = consumer.getMetrics().persistedMessages;

    await deviceClient.publishAsync(
      topic,
      v2Payload,
      { qos: 1 },
    );

    await waitUntil(
      () =>
        consumer!.getMetrics().persistedMessages ===
        v2PersistedBaseline + 1,
      "first v2 telemetry persistence",
    );

    assert.equal(await countMeasurements(), 7);

    console.log(
      "[PASS] MQTT v2 persisted temperature and independent validity states.",
    );

    const duplicateBaseline = consumer.getMetrics().duplicateMessages;

    await deviceClient.publishAsync(
      topic,
      v2Payload,
      { qos: 1 },
    );

    await waitUntil(
      () =>
        consumer!.getMetrics().duplicateMessages ===
        duplicateBaseline + 1,
      "duplicate v2 telemetry detection",
    );

    assert.equal(await countMeasurements(), 7);

    console.log("[PASS] Identical MQTT v2 retransmission ignored.");

    const conflictBaseline = consumer.getMetrics().rejectedMessages;

    await deviceClient.publishAsync(
      topic,
      JSON.stringify({
        protocolVersion: 2,
        messageId: v2MessageId,
        deviceId,
        measurements: [
          {
            capabilityCode: "TEMPERATURE",
            value: 99,
          },
          {
            capabilityCode: "TEMPERATURE_VALID",
            value: true,
          },
        ],
      }),
      { qos: 1 },
    );

    await waitUntil(
      () =>
        consumer!.getMetrics().rejectedMessages ===
        conflictBaseline + 1,
      "v2 messageId conflict rejection",
    );

    assert.equal(await countMeasurements(), 7);

    const v2Receipts = await pool.query<{
      message_id: string;
      measurement_count: number;
    }>(
      `SELECT message_id, measurement_count
       FROM device_telemetry_messages
       WHERE home_id = $1`,
      [homeId],
    );

    assert.equal(v2Receipts.rowCount, 1);
    assert.equal(v2Receipts.rows[0]?.message_id, v2MessageId);
    assert.equal(v2Receipts.rows[0]?.measurement_count, 5);

    console.log("[PASS] Reused MQTT v2 messageId with changed payload rejected.");
    console.log("[PASS] Exactly one v2 receipt persisted with five measurements.");

    // Temperatura inválida y humedad válida:
    // no debe aparecer una nueva lectura numérica de temperatura.
    const humidityOnlyMessageId = randomUUID();

    const humidityOnlyPayload = JSON.stringify({
      protocolVersion: 2,
      messageId: humidityOnlyMessageId,
      deviceId,
      measurements: [
        {
          capabilityCode: "HUMIDITY",
          value: 49,
        },
        {
          capabilityCode: "TEMPERATURE_VALID",
          value: false,
        },
        {
          capabilityCode: "HUMIDITY_VALID",
          value: true,
        },
        {
          capabilityCode: "SENSOR_COMMUNICATION_AVAILABLE",
          value: true,
        },
        {
          capabilityCode: "ACTUATOR_FAULT",
          value: false,
        },
      ],
    });

    const humidityPersistedBaseline =
      consumer.getMetrics().persistedMessages;

    await deviceClient.publishAsync(
      topic,
      humidityOnlyPayload,
      { qos: 1 },
    );

    await waitUntil(
      () =>
        consumer!.getMetrics().persistedMessages ===
        humidityPersistedBaseline + 1,
      "humidity-only telemetry persistence",
    );

    assert.equal(await countMeasurements(), 12);

    const independentMeasurements = await pool.query<{
      capability_code: string;
      count: string;
    }>(
      `SELECT
         ct.code AS capability_code,
         COUNT(*)::text AS count
       FROM measurements m
       INNER JOIN device_capabilities dc
         ON dc.home_id = m.home_id
        AND dc.id = m.capability_id
       INNER JOIN capability_types ct
         ON ct.code = dc.capability_type_code
       WHERE m.home_id = $1
         AND ct.code IN ('TEMPERATURE', 'HUMIDITY')
       GROUP BY ct.code`,
      [homeId],
    );

    const independentCounts = new Map(
      independentMeasurements.rows.map((row) => [
        row.capability_code,
        Number(row.count),
      ]),
    );

    assert.equal(independentCounts.get("TEMPERATURE"), 2);
    assert.equal(independentCounts.get("HUMIDITY"), 2);

    console.log(
      "[PASS] Invalid temperature omitted while valid humidity was persisted.",
    );

    // Sin comunicación: ambas mediciones son inválidas.
    // Solo se persisten los cuatro estados booleanos.
    const communicationFailureMessageId = randomUUID();

    const communicationFailurePayload = JSON.stringify({
      protocolVersion: 2,
      messageId: communicationFailureMessageId,
      deviceId,
      measurements: [
        {
          capabilityCode: "TEMPERATURE_VALID",
          value: false,
        },
        {
          capabilityCode: "HUMIDITY_VALID",
          value: false,
        },
        {
          capabilityCode: "SENSOR_COMMUNICATION_AVAILABLE",
          value: false,
        },
        {
          capabilityCode: "ACTUATOR_FAULT",
          value: true,
        },
      ],
    });

    const communicationPersistedBaseline =
      consumer.getMetrics().persistedMessages;

    await deviceClient.publishAsync(
      topic,
      communicationFailurePayload,
      { qos: 1 },
    );

    await waitUntil(
      () =>
        consumer!.getMetrics().persistedMessages ===
        communicationPersistedBaseline + 1,
      "sensor communication failure telemetry persistence",
    );

    assert.equal(await countMeasurements(), 16);

    const finalEnvironmentalStates = await pool.query<{
      code: string;
      reported_value: unknown;
    }>(
      `SELECT
         ct.code,
         dcs.reported_value
       FROM device_capability_states dcs
       INNER JOIN device_capabilities dc
         ON dc.home_id = dcs.home_id
        AND dc.id = dcs.capability_id
       INNER JOIN capability_types ct
         ON ct.code = dc.capability_type_code
       WHERE dcs.home_id = $1
         AND ct.code IN (
           'TEMPERATURE_VALID',
           'HUMIDITY_VALID',
           'SENSOR_COMMUNICATION_AVAILABLE',
           'ACTUATOR_FAULT'
         )`,
      [homeId],
    );

    const finalStateMap = new Map(
      finalEnvironmentalStates.rows.map((row) => [
        row.code,
        row.reported_value,
      ]),
    );

    assert.equal(finalStateMap.get("TEMPERATURE_VALID"), false);
    assert.equal(finalStateMap.get("HUMIDITY_VALID"), false);
    assert.equal(finalStateMap.get("SENSOR_COMMUNICATION_AVAILABLE"), false);
    assert.equal(finalStateMap.get("ACTUATOR_FAULT"), true);

    console.log(
      "[PASS] Communication failure persisted without false numeric readings.",
    );
    console.log(
      "[PASS] Independent environmental and actuator states updated correctly.",
    );

    const mismatchBaseline = consumer.getMetrics().rejectedMessages;

    await deviceClient.publishAsync(
      topic,
      JSON.stringify({
        protocolVersion: 1,
        deviceId: otherDeviceId,
        measurements: [
          {
            capabilityCode: "TEMPERATURE",
            value: 99,
          },
        ],
      }),
      { qos: 1 },
    );

    await waitUntil(
      () =>
        consumer!.getMetrics().rejectedMessages >
        mismatchBaseline,
      "device ID mismatch rejection",
    );

    assert.equal(await countMeasurements(), 16);

    console.log("[PASS] Payload device ID mismatch rejected.");

    const malformedBaseline = consumer.getMetrics().rejectedMessages;

    await deviceClient.publishAsync(
      topic,
      "{invalid-json",
      { qos: 1 },
    );

    await waitUntil(
      () =>
        consumer!.getMetrics().rejectedMessages >
        malformedBaseline,
      "malformed JSON rejection",
    );

    assert.equal(await countMeasurements(), 16);

    console.log("[PASS] Malformed JSON rejected.");

    const capabilityBaseline = consumer.getMetrics().rejectedMessages;

    await deviceClient.publishAsync(
      topic,
      JSON.stringify({
        protocolVersion: 1,
        deviceId,
        measurements: [
          {
            capabilityCode: "CO2_CONCENTRATION",
            value: 500,
          },
        ],
      }),
      { qos: 1 },
    );

    await waitUntil(
      () =>
        consumer!.getMetrics().rejectedMessages >
        capabilityBaseline,
      "unconfigured capability rejection",
    );

    assert.equal(await countMeasurements(), 16);

    console.log("[PASS] Unconfigured capability rejected.");

    const typeBaseline = consumer.getMetrics().rejectedMessages;

    await deviceClient.publishAsync(
      topic,
      JSON.stringify({
        protocolVersion: 1,
        deviceId,
        measurements: [
          {
            capabilityCode: "TEMPERATURE",
            value: "twenty-one",
          },
        ],
      }),
      { qos: 1 },
    );

    await waitUntil(
      () =>
        consumer!.getMetrics().rejectedMessages >
        typeBaseline,
      "measurement type mismatch rejection",
    );

    assert.equal(await countMeasurements(), 16);

    console.log("[PASS] Capability value type mismatch rejected.");

    const finalMetrics = consumer.getMetrics();

    assert.equal(
      finalMetrics.persistedMessages,
      baselineMetrics.persistedMessages + 4,
    );

    assert.equal(
      finalMetrics.duplicateMessages,
      baselineMetrics.duplicateMessages + 1,
    );

    assert.equal(
      finalMetrics.rejectedMessages,
      baselineMetrics.rejectedMessages + 5,
    );

    assert.equal(
      finalMetrics.receivedMessages,
      baselineMetrics.receivedMessages + 10,
    );

    console.log("[METRICS]", finalMetrics);
    console.log("===== ALL DEVICE TELEMETRY MQTT CHECKS PASSED =====");
  } finally {
    if (deviceClient) {
      await deviceClient.endAsync(false).catch(() => undefined);
    }

    if (connections && credentialId) {
      try {
        await connections.dynamicSecurity.deleteClient(credentialId);
        console.log("[CLEANUP] Temporary Mosquitto identity removed.");
      } catch (error) {
        console.error(
          "[CLEANUP] Could not remove temporary Mosquitto identity:",
          error instanceof Error ? error.message : error,
        );
        process.exitCode = 1;
      }
    }

    if (connections) {
      await connections.close();
    }

    if (consumer) {
      await consumer.stop().catch((error: unknown) => {
        console.error("Telemetry consumer shutdown failed:", error);
        process.exitCode = 1;
      });
    }

    await cleanupDatabase();

    await loggerOwner.close();
    await pool.end();
  }
};

run().catch((error: unknown) => {
  console.error("Device telemetry MQTT verification failed:", error);
  process.exitCode = 1;
});
