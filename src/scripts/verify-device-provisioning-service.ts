import { createHash, randomBytes, randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";
import Fastify from "fastify";
import { connect, type MqttClient } from "mqtt";

import { env } from "../config/env.js";
import { db, pool } from "../database/client.js";
import { users } from "../database/schema/users.js";
import { homes, homeMemberships } from "../database/schema/homes.js";
import { spaces } from "../database/schema/spaces.js";
import { devices } from "../database/schema/devices.js";
import { deviceCredentials } from "../database/schema/device-credentials.js";

import { createMqttConnections } from "../messaging/mqtt/connections.js";

import { PostgresDeviceCredentialRepository } from "../infrastructure/database/postgres-device-credential-repository.js";
import { MosquittoDeviceIdentityProvisioner } from "../infrastructure/messaging/mosquitto-device-identity-provisioner.js";

import {
  DeviceProvisioningError,
  DeviceProvisioningService,
} from "../application/devices/device-provisioning-service.js";

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "Unknown error";
}

async function waitForConnection(
  client: MqttClient,
  identity: string,
): Promise<void> {
  if (client.connected) return;

  await new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => {
      cleanup();
      reject(new Error(`Connection timeout: ${identity}`));
    }, env.MQTT_CONNECT_TIMEOUT_MS + 5000);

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
  });
}

async function main(): Promise<void> {
  if (env.DATABASE_NAME !== "homelab_migration_test") {
    throw new Error(
      "Safety check failed: this integration test only accepts homelab_migration_test.",
    );
  }

  const loggerOwner = Fastify({
    logger: { level: "silent" },
  });

  const connections = createMqttConnections(loggerOwner.log);

  const userId = randomUUID();
  const homeId = randomUUID();
  const spaceId = randomUUID();
  const deviceId = randomUUID();

  const credentialIds = new Set<string>();

  let fixtureCreated = false;
  let deviceClient: MqttClient | undefined;

  const cleanupWarnings: string[] = [];

  try {
    console.info("===== VERIFICANDO BASE DE PRUEBA =====");
    console.info(`Base de datos: ${env.DATABASE_NAME}`);

    await pool.query("SELECT 1");

    console.info("PASS: PostgreSQL disponible.");

    console.info("\n===== ESPERANDO SERVICIOS MQTT =====");

    await Promise.all([
      waitForConnection(connections.backend, "backend"),
      waitForConnection(connections.provisioner, "provisioner"),
    ]);

    console.info("PASS: backend y provisioner conectados.");

    console.info("\n===== CREANDO DATOS TEMPORALES =====");

    await db.transaction(async (transaction) => {
      await transaction.insert(users).values({
        id: userId,
        email: `provisioning-${userId}@example.invalid`,
        passwordHash: createHash("sha256")
          .update(randomBytes(32))
          .digest("hex"),
        displayName: "Provisioning Integration Test",
      });

      await transaction.insert(homes).values({
        id: homeId,
        name: `Provisioning Test ${userId.slice(0, 8)}`,
        timezone: "Etc/UTC",
      });

      await transaction.insert(homeMemberships).values({
        homeId,
        userId,
        role: "OWNER",
        status: "ACTIVE",
      });

      await transaction.insert(spaces).values({
        id: spaceId,
        homeId,
        name: `Test Room ${userId.slice(0, 8)}`,
      });

      await transaction.insert(devices).values({
        id: deviceId,
        homeId,
        currentSpaceId: spaceId,
        deviceKey: `TEST-${deviceId}`,
        name: "Provisioning Integration Device",
        status: "OFFLINE",
      });
    });

    fixtureCreated = true;

    console.info("PASS: usuario, vivienda, habitación y dispositivo creados.");

    console.info("\n===== INICIALIZANDO SERVICIO =====");

    const repository = new PostgresDeviceCredentialRepository(db);

    const identityProvisioner =
      new MosquittoDeviceIdentityProvisioner(
        connections.dynamicSecurity,
      );

    const service = new DeviceProvisioningService(
      repository,
      identityProvisioner,
    );

    console.info("PASS: dependencias conectadas.");

    console.info("\n===== APROVISIONANDO DISPOSITIVO =====");

    let result;

    try {
      result = await service.provision({
        homeId,
        deviceId,
        name: "Integration Test Credential",
      });

      credentialIds.add(result.credentialId);
    } catch (error) {
      if (error instanceof DeviceProvisioningError) {
        credentialIds.add(error.credentialId);
      }

      throw error;
    }

    console.info("PASS: servicio de aprovisionamiento ejecutado.");
    console.info(`Credential ID: ${result.credentialId}`);

    console.info("\n===== VERIFICANDO POSTGRESQL =====");

    const storedCredentials = await db
      .select({
        id: deviceCredentials.id,
        tokenHash: deviceCredentials.tokenHash,
        provisioningStatus: deviceCredentials.provisioningStatus,
      })
      .from(deviceCredentials)
      .where(eq(deviceCredentials.id, result.credentialId));

    const storedCredential = storedCredentials[0];

    if (!storedCredential) {
      throw new Error("Credential was not persisted in PostgreSQL.");
    }

    if (storedCredential.provisioningStatus !== "ACTIVE") {
      throw new Error(
        `Unexpected credential status: ${storedCredential.provisioningStatus}`,
      );
    }

    const expectedTokenHash = createHash("sha256")
      .update(result.mqttPassword, "utf8")
      .digest("hex");

    if (storedCredential.tokenHash !== expectedTokenHash) {
      throw new Error("Persisted token hash does not match the generated token.");
    }

    if (storedCredential.tokenHash === result.mqttPassword) {
      throw new Error("Plain MQTT password was persisted.");
    }

    console.info("PASS: credencial persistida como ACTIVE.");
    console.info("PASS: PostgreSQL conserva el SHA-256, no el token original.");

    console.info("\n===== VERIFICANDO AUTENTICACION MQTT =====");

    deviceClient = connect({
      host: env.MQTT_HOST,
      port: env.MQTT_PORT,
      protocol: "mqtt",
      protocolVersion: 5,

      username: result.mqttUsername,
      password: result.mqttPassword,
      clientId: result.mqttClientId,

      clean: true,
      keepalive: 30,

      connectTimeout: env.MQTT_CONNECT_TIMEOUT_MS,
      reconnectPeriod: 0,
    });

    deviceClient.on("error", (error) => {
      console.error("MQTT test device error:", error.message);
    });

    await waitForConnection(deviceClient, "provisioned device");

    console.info("PASS: el dispositivo se autenticó con las credenciales generadas.");

    console.info("\n===== VERIFICANDO PERMISOS DEL DISPOSITIVO =====");

    const commandsTopic =
      `homelab/v1/devices/${deviceId}/commands`;

    const grants = await deviceClient.subscribeAsync(
      commandsTopic,
      { qos: 1 },
    );

    if (
      grants.length === 0 ||
      grants.some((grant) => grant.qos === 128)
    ) {
      throw new Error("Provisioned device could not subscribe to its commands.");
    }

    console.info("PASS: el dispositivo puede suscribirse a sus comandos.");

    console.info("\n===== VERIFICANDO CREDENCIAL DUPLICADA =====");

    try {
      const duplicate = await service.provision({
        homeId,
        deviceId,
        name: "Duplicate Integration Credential",
      });

      credentialIds.add(duplicate.credentialId);

      throw new Error(
        "Duplicate provisioning unexpectedly succeeded.",
      );
    } catch (error) {
      if (
        error instanceof Error &&
        error.message ===
          "The device already has an active or pending credential."
      ) {
        console.info("PASS: se rechazó una segunda credencial para el mismo dispositivo.");
      } else {
        throw error;
      }
    }

    const finalCredentials = await db
      .select({
        id: deviceCredentials.id,
      })
      .from(deviceCredentials)
      .where(eq(deviceCredentials.deviceId, deviceId));

    if (finalCredentials.length !== 1) {
      throw new Error(
        `Expected exactly one credential, found ${finalCredentials.length}.`,
      );
    }

    console.info("PASS: existe exactamente una credencial para el dispositivo.");

    console.info("\nTODAS LAS PRUEBAS DE APROVISIONAMIENTO SUPERADAS.");
  } finally {
    if (deviceClient) {
      try {
        await deviceClient.endAsync(false);
      } catch (error) {
        cleanupWarnings.push(
          `Could not close temporary MQTT client: ${errorMessage(error)}`,
        );
      }
    }

    let brokerCleanupConfirmed = true;

    for (const credentialId of credentialIds) {
      try {
        await connections.dynamicSecurity.deleteClient(credentialId);
        console.info(`Cliente temporal eliminado de Mosquitto: ${credentialId}`);
      } catch (error) {
        brokerCleanupConfirmed = false;

        cleanupWarnings.push(
          `Could not confirm MQTT identity removal for ${credentialId}: ${errorMessage(error)}`,
        );
      }
    }

    if (fixtureCreated && brokerCleanupConfirmed) {
      try {
        await db.transaction(async (transaction) => {
          await transaction
            .delete(deviceCredentials)
            .where(eq(deviceCredentials.deviceId, deviceId));

          await transaction
            .delete(devices)
            .where(eq(devices.id, deviceId));

          await transaction
            .delete(spaces)
            .where(eq(spaces.id, spaceId));

          await transaction
            .delete(homeMemberships)
            .where(eq(homeMemberships.homeId, homeId));

          await transaction
            .delete(homes)
            .where(eq(homes.id, homeId));

          await transaction
            .delete(users)
            .where(eq(users.id, userId));
        });

        console.info("Datos temporales eliminados de homelab_migration_test.");
      } catch (error) {
        cleanupWarnings.push(
          `Could not remove database fixture: ${errorMessage(error)}`,
        );
      }
    } else if (fixtureCreated) {
      cleanupWarnings.push(
        "Database fixture retained because MQTT identity removal could not be confirmed. Manual reconciliation is required.",
      );
    }

    await connections.close();
    await loggerOwner.close();
    await pool.end();

    for (const warning of cleanupWarnings) {
      console.error("CLEANUP WARNING:", warning);
    }

    if (cleanupWarnings.length > 0) {
      process.exitCode = 1;
    }
  }
}

try {
  await main();
} catch (error) {
  console.error("FAIL:", errorMessage(error));
  process.exitCode = 1;
}
