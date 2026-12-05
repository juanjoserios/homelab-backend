import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";

import Fastify from "fastify";
import { type MqttClient } from "mqtt";

import { env } from "../config/env.js";
import { db, pool } from "../database/client.js";

import { createMqttConnections } from "../messaging/mqtt/connections.js";
import { deviceTelemetryTopic } from "../messaging/mqtt/device-topics.js";

import { DeviceProvisioningService } from "../application/devices/device-provisioning-service.js";
import { DeviceTelemetryIngestionService } from "../application/devices/device-telemetry-ingestion-service.js";

import { PostgresDeviceCredentialRepository } from "../infrastructure/database/postgres-device-credential-repository.js";
import { PostgresDeviceTelemetryRepository } from "../infrastructure/database/postgres-device-telemetry-repository.js";
import { MosquittoDeviceIdentityProvisioner } from "../infrastructure/messaging/mosquitto-device-identity-provisioner.js";
import { DeviceTelemetryMqttConsumer } from "../infrastructure/messaging/device-telemetry-mqtt-consumer.js";

const homeId = randomUUID();
const spaceId = randomUUID();
const deviceId = randomUUID();

const loggerOwner = Fastify({ logger: { level: "silent" } });

type Connections = ReturnType<typeof createMqttConnections>;

let firstConnections: Connections | undefined;
let secondConnections: Connections | undefined;
let cleanupConnections: Connections | undefined;

let firstConsumer: DeviceTelemetryMqttConsumer | undefined;
let secondConsumer: DeviceTelemetryMqttConsumer | undefined;
let deviceClient: MqttClient | undefined;

let credentialId: string | undefined;
let homeCreated = false;
let firstConnectionsClosed = false;
let secondConnectionsClosed = false;

const delay = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

const waitForConnection = async (
  client: MqttClient,
  identity: string,
): Promise<void> => {
  if (client.connected) return;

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
  const deadline = Date.now() + 15_000;

  while (Date.now() < deadline) {
    if (condition()) return;
    await delay(100);
  }

  throw new Error(`Timeout waiting for ${description}.`);
};

const createFixtures = async (): Promise<void> => {
  await pool.query(
    `INSERT INTO homes (id, name, timezone)
     VALUES ($1, $2, $3)`,
    [homeId, `Persistent MQTT ${homeId.slice(0, 8)}`, "Etc/UTC"],
  );

  homeCreated = true;

  await pool.query(
    `INSERT INTO spaces (id, home_id, name)
     VALUES ($1, $2, $3)`,
    [spaceId, homeId, "Persistent Session Lab"],
  );

  await pool.query(
    `INSERT INTO devices
       (id, home_id, current_space_id, device_key, name)
     VALUES ($1, $2, $3, $4, $5)`,
    [deviceId, homeId, spaceId, `PERSIST-${deviceId}`, "Persistent Test Device"],
  );

  await pool.query(
    `INSERT INTO device_capabilities
       (home_id, device_id, capability_type_code, instance_key)
     VALUES ($1, $2, 'TEMPERATURE', 'default')`,
    [homeId, deviceId],
  );

  console.log("[PASS] Persistent-session fixtures created.");
};

const cleanupDatabase = async (): Promise<void> => {
  if (!homeCreated) return;

  const client = await pool.connect();

  try {
    await client.query("BEGIN");
    await client.query("DELETE FROM measurements WHERE home_id = $1", [homeId]);
    await client.query("DELETE FROM device_capability_states WHERE home_id = $1", [homeId]);
    await client.query("DELETE FROM device_credentials WHERE home_id = $1", [homeId]);
    await client.query("DELETE FROM device_capabilities WHERE home_id = $1", [homeId]);
    await client.query("DELETE FROM devices WHERE home_id = $1", [homeId]);
    await client.query("DELETE FROM spaces WHERE home_id = $1", [homeId]);
    await client.query("DELETE FROM homes WHERE id = $1", [homeId]);
    await client.query("COMMIT");

    console.log("[CLEANUP] PostgreSQL fixtures removed.");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
};

const deleteTemporaryBrokerIdentity = async (): Promise<void> => {
  if (!credentialId) return;

  const activeConnections =
    secondConnections ??
    firstConnections ??
    cleanupConnections;

  if (!activeConnections?.provisioner.connected) {
    cleanupConnections = createMqttConnections(loggerOwner.log);

    await waitForConnection(
      cleanupConnections.provisioner,
      "cleanup provisioner",
    );
  }

  const broker = cleanupConnections ??
    secondConnections ??
    firstConnections;

  if (!broker) {
    throw new Error("No MQTT provisioner connection available for cleanup.");
  }

  await broker.dynamicSecurity.deleteClient(credentialId);
  credentialId = undefined;

  console.log("[CLEANUP] Temporary Mosquitto identity removed.");
};

const run = async (): Promise<void> => {
  if (env.DATABASE_NAME !== "homelab_migration_test") {
    throw new Error(
      `Unsafe database selected: ${env.DATABASE_NAME}. ` +
      "Only homelab_migration_test is allowed.",
    );
  }

  console.log("===== MQTT PERSISTENT SESSION VERIFICATION =====");
  console.log(`Database: ${env.DATABASE_NAME}`);
  console.log(`Backend Client ID: ${env.MQTT_BACKEND_CLIENT_ID}`);

  try {
    await createFixtures();

    firstConnections = createMqttConnections(loggerOwner.log, {
      manualBackendConnect: true,
    });

    await waitForConnection(
      firstConnections.provisioner,
      "first provisioner",
    );

    const provisioning = new DeviceProvisioningService(
      new PostgresDeviceCredentialRepository(db),
      new MosquittoDeviceIdentityProvisioner(
        firstConnections.dynamicSecurity,
      ),
    );

    const credential = await provisioning.provision({
      homeId,
      deviceId,
      name: "Persistent Session Test Credential",
    });

    credentialId = credential.credentialId;

    console.log("[PASS] Temporary device identity provisioned.");

    deviceClient = (await import("mqtt")).connect({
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
      loggerOwner.log.error({ err: error }, "Persistent test device error");
    });

    await waitForConnection(deviceClient, "persistent test device");

    console.log("[PASS] Test device connected.");

    firstConsumer = new DeviceTelemetryMqttConsumer(
      firstConnections.backend,
      new DeviceTelemetryIngestionService(
        new PostgresDeviceTelemetryRepository(db),
      ),
      loggerOwner.log,
      true,
    );

    await firstConsumer.start();

    assert.equal(firstConsumer.isSubscribed(), true);
    assert.equal(firstConnections.backend.connected, true);

    console.log("[PASS] First backend session subscribed.");

    await firstConnections.close();
    firstConnectionsClosed = true;

    await firstConsumer.stop();

    assert.equal(firstConnections.backend.connected, false);

    console.log("[PASS] Backend disconnected without unsubscribing.");

    const offlineTopic = deviceTelemetryTopic(deviceId);

    await deviceClient.publishAsync(
      offlineTopic,
      JSON.stringify({
        protocolVersion: 1,
        deviceId,
        measurements: [
          {
            capabilityCode: "TEMPERATURE",
            value: 19.75,
          },
        ],
      }),
      { qos: 1 },
    );

    console.log("[PASS] Device published QoS 1 telemetry while backend was offline.");

    const beforeReconnect = await pool.query<{ count: string }>(
      "SELECT COUNT(*)::text AS count FROM measurements WHERE home_id = $1",
      [homeId],
    );

    assert.equal(Number(beforeReconnect.rows[0]?.count ?? "0"), 0);

    console.log("[PASS] Measurement was not prematurely persisted.");

    console.log("[INFO] Restarting Mosquitto with a graceful 30-second timeout.");

    const restartOutput = execFileSync(
      "docker",
      ["restart", "--timeout", "30", "homelab-mqtt"],
      {
        encoding: "utf8",
        timeout: 60_000,
      },
    ).trim();

    assert.match(restartOutput, /homelab-mqtt/);

    console.log("[PASS] Mosquitto container restarted.");

    secondConnections = createMqttConnections(loggerOwner.log, {
      manualBackendConnect: true,
    });

    await waitForConnection(
      secondConnections.provisioner,
      "second provisioner",
    );

    let sessionPresent: boolean | undefined;

    secondConnections.backend.once("connect", (packet) => {
      sessionPresent = packet.sessionPresent;
    });

    secondConsumer = new DeviceTelemetryMqttConsumer(
      secondConnections.backend,
      new DeviceTelemetryIngestionService(
        new PostgresDeviceTelemetryRepository(db),
      ),
      loggerOwner.log,
      true,
    );

    await secondConsumer.start();

    assert.equal(secondConnections.backend.connected, true);
    assert.equal(sessionPresent, true);

    console.log("[PASS] Broker resumed the previous persistent session.");

    await waitUntil(
      () => secondConsumer!.getMetrics().persistedMessages === 1,
      "queued telemetry persistence after reconnect",
    );

    const persisted = await pool.query<{
      value_numeric: string;
      source: string;
      quality: string;
    }>(
      `SELECT value_numeric, source, quality
       FROM measurements
       WHERE home_id = $1`,
      [homeId],
    );

    assert.equal(persisted.rowCount, 1);
    assert.equal(persisted.rows[0]?.value_numeric, "19.750000");
    assert.equal(persisted.rows[0]?.source, "PHYSICAL");
    assert.equal(persisted.rows[0]?.quality, "VALID");

    console.log("[PASS] Offline queued message persisted after reconnection.");
    console.log("[METRICS]", secondConsumer.getMetrics());
    console.log("===== ALL PERSISTENT SESSION CHECKS PASSED =====");
  } finally {
    if (deviceClient) {
      await deviceClient.endAsync(false).catch(() => undefined);
    }

    try {
      await deleteTemporaryBrokerIdentity();
    } catch (error) {
      console.error(
        "[CLEANUP] Could not remove temporary broker identity:",
        error instanceof Error ? error.message : error,
      );
      process.exitCode = 1;
    }

    if (secondConnections && !secondConnectionsClosed) {
      await secondConnections.close().catch(() => undefined);
      secondConnectionsClosed = true;
    }

    if (secondConsumer) {
      await secondConsumer.stop().catch(() => undefined);
    }

    if (firstConnections && !firstConnectionsClosed) {
      await firstConnections.close().catch(() => undefined);
      firstConnectionsClosed = true;
    }

    if (firstConsumer) {
      await firstConsumer.stop().catch(() => undefined);
    }

    if (cleanupConnections) {
      await cleanupConnections.close().catch(() => undefined);
    }

    await cleanupDatabase();
    await loggerOwner.close();
    await pool.end();
  }
};

run().catch((error: unknown) => {
  console.error("Persistent MQTT session verification failed:", error);
  process.exitCode = 1;
});
