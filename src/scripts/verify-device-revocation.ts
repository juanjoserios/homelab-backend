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
import { DynamicSecurityCommandError } from "../messaging/mqtt/dynamic-security-client.js";

import { PostgresDeviceCredentialRepository } from "../infrastructure/database/postgres-device-credential-repository.js";

import { MosquittoDeviceIdentityProvisioner } from "../infrastructure/messaging/mosquitto-device-identity-provisioner.js";

import { DeviceProvisioningService } from "../application/devices/device-provisioning-service.js";

import { DeviceCredentialRevocationService } from "../application/devices/device-credential-revocation-service.js";

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "Unknown error";
}

function waitForConnection(
  client: MqttClient,
  identity: string,
): Promise<void> {
  if (client.connected) return Promise.resolve();

  return new Promise((resolve, reject) => {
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

function waitForDisconnect(
  client: MqttClient,
  identity: string,
): Promise<void> {
  if (!client.connected) return Promise.resolve();

  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      cleanup();
      reject(
        new Error(`Timed out waiting for disconnection: ${identity}`),
      );
    }, 10_000);

    const onClose = (): void => {
      cleanup();
      resolve();
    };

    const cleanup = (): void => {
      clearTimeout(timeout);
      client.removeListener("close", onClose);
    };

    client.once("close", onClose);

    if (!client.connected) {
      onClose();
    }
  });
}

async function expectAuthenticationDenied(
  username: string,
  password: string,
  clientId: string,
): Promise<void> {
  const client = connect({
    host: env.MQTT_HOST,
    port: env.MQTT_PORT,
    protocol: "mqtt",
    protocolVersion: 5,

    username,
    password,
    clientId,

    clean: true,
    keepalive: 30,

    connectTimeout: env.MQTT_CONNECT_TIMEOUT_MS,
    reconnectPeriod: 0,
  });

  let errorMessageReceived: string | undefined;

  try {
    errorMessageReceived = await new Promise<string>(
      (resolve, reject) => {
        const timeout = setTimeout(() => {
          cleanup();
          reject(
            new Error(
              "No authentication rejection was received from Mosquitto.",
            ),
          );
        }, env.MQTT_CONNECT_TIMEOUT_MS + 5000);

        const onConnect = (): void => {
          cleanup();
          reject(
            new Error(
              "A revoked MQTT credential was unexpectedly authenticated.",
            ),
          );
        };

        const onError = (error: Error): void => {
          cleanup();
          resolve(error.message);
        };

        const cleanup = (): void => {
          clearTimeout(timeout);
          client.removeListener("connect", onConnect);
          client.removeListener("error", onError);
        };

        client.once("connect", onConnect);
        client.once("error", onError);
      },
    );
  } finally {
    await client.endAsync(false).catch(() => undefined);
  }

  if (!errorMessageReceived.toLowerCase().includes("not authorized")) {
    throw new Error(
      `Authentication was rejected for an unexpected reason: ${errorMessageReceived}`,
    );
  }
}

function createDeviceClient(
  username: string,
  password: string,
  clientId: string,
): MqttClient {
  const client = connect({
    host: env.MQTT_HOST,
    port: env.MQTT_PORT,
    protocol: "mqtt",
    protocolVersion: 5,

    username,
    password,
    clientId,

    clean: true,
    keepalive: 30,

    connectTimeout: env.MQTT_CONNECT_TIMEOUT_MS,
    reconnectPeriod: 0,
  });

  client.on("error", (error) => {
    console.error("Temporary MQTT device error:", error.message);
  });

  return client;
}

async function main(): Promise<void> {
  if (env.DATABASE_NAME !== "homelab_migration_test") {
    throw new Error(
      "Safety check failed: only homelab_migration_test is allowed.",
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

  let activeDeviceClient: MqttClient | undefined;
  let replacementDeviceClient: MqttClient | undefined;

  const cleanupWarnings: string[] = [];

  try {
    console.info("===== VERIFICANDO ENTORNO =====");

    await pool.query("SELECT 1");

    console.info("PASS: PostgreSQL disponible.");
    console.info(`Base: ${env.DATABASE_NAME}`);

    await Promise.all([
      waitForConnection(connections.backend, "backend"),
      waitForConnection(connections.provisioner, "provisioner"),
    ]);

    console.info("PASS: servicios MQTT conectados.");

    console.info("\n===== CREANDO DISPOSITIVO TEMPORAL =====");

    await db.transaction(async (transaction) => {
      await transaction.insert(users).values({
        id: userId,
        email: `revocation-${userId}@example.invalid`,
        passwordHash: createHash("sha256")
          .update(randomBytes(32))
          .digest("hex"),
        displayName: "Revocation Integration Test",
      });

      await transaction.insert(homes).values({
        id: homeId,
        name: `Revocation Test ${userId.slice(0, 8)}`,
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
        name: `Revocation Room ${userId.slice(0, 8)}`,
      });

      await transaction.insert(devices).values({
        id: deviceId,
        homeId,
        currentSpaceId: spaceId,
        deviceKey: `REVOCATION-${deviceId}`,
        name: "Revocation Integration Device",
        status: "OFFLINE",
      });
    });

    fixtureCreated = true;

    console.info("PASS: datos temporales creados.");

    const repository = new PostgresDeviceCredentialRepository(db);

    const identityProvisioner =
      new MosquittoDeviceIdentityProvisioner(
        connections.dynamicSecurity,
      );

    const provisioningService = new DeviceProvisioningService(
      repository,
      identityProvisioner,
    );

    const revocationService = new DeviceCredentialRevocationService(
      repository,
      identityProvisioner,
    );

    console.info("\n===== APROVISIONANDO CREDENCIAL =====");

    const credential = await provisioningService.provision({
      homeId,
      deviceId,
      name: "Revocation Integration Credential",
    });

    credentialIds.add(credential.credentialId);

    console.info("PASS: credencial creada.");

    console.info("\n===== CONECTANDO DISPOSITIVO =====");

    activeDeviceClient = createDeviceClient(
      credential.mqttUsername,
      credential.mqttPassword,
      credential.mqttClientId,
    );

    await waitForConnection(
      activeDeviceClient,
      "revocation test device",
    );

    console.info("PASS: dispositivo conectado a Mosquitto.");

    console.info("\n===== REVOCANDO CREDENCIAL =====");

    const disconnected = waitForDisconnect(
      activeDeviceClient,
      "revocation test device",
    );

    const revocation = await revocationService.revoke(
      credential.credentialId,
    );

    if (
      revocation.status !== "REVOKED" ||
      revocation.alreadyRevoked
    ) {
      throw new Error("Unexpected first revocation result.");
    }

    await disconnected;

    console.info("PASS: Mosquitto desconectó al dispositivo activo.");
    console.info("PASS: servicio confirmó la revocación.");

    console.info("\n===== VERIFICANDO POSTGRESQL =====");

    const storedCredentials = await db
      .select({
        provisioningStatus: deviceCredentials.provisioningStatus,
        revokedAt: deviceCredentials.revokedAt,
        tokenHash: deviceCredentials.tokenHash,
      })
      .from(deviceCredentials)
      .where(eq(deviceCredentials.id, credential.credentialId));

    const storedCredential = storedCredentials[0];

    if (!storedCredential) {
      throw new Error("Revoked credential not found in PostgreSQL.");
    }

    if (
      storedCredential.provisioningStatus !== "REVOKED" ||
      storedCredential.revokedAt === null
    ) {
      throw new Error("PostgreSQL did not confirm REVOKED.");
    }

    const expectedHash = createHash("sha256")
      .update(credential.mqttPassword, "utf8")
      .digest("hex");

    if (storedCredential.tokenHash !== expectedHash) {
      throw new Error("Credential hash changed unexpectedly.");
    }

    console.info("PASS: estado REVOKED persistido.");
    console.info("PASS: fecha de revocación registrada.");

    console.info("\n===== VERIFICANDO MOSQUITTO =====");

    const brokerClient = await connections.dynamicSecurity.getClient(
      credential.mqttUsername,
    );

    if (!brokerClient.disabled) {
      throw new Error("Mosquitto did not mark the client as disabled.");
    }

    if (brokerClient.clientId !== deviceId) {
      throw new Error("Mosquitto returned an unexpected client ID.");
    }

    console.info("PASS: identidad MQTT deshabilitada.");
    console.info("PASS: Client ID asociado correctamente.");

    console.info("\n===== VERIFICANDO RECHAZO DE RECONEXION =====");

    await expectAuthenticationDenied(
      credential.mqttUsername,
      credential.mqttPassword,
      deviceId,
    );

    console.info("PASS: Mosquitto rechazó la credencial revocada.");

    console.info("\n===== VERIFICANDO IDEMPOTENCIA =====");

    const repeatedRevocation = await revocationService.revoke(
      credential.credentialId,
    );

    if (
      repeatedRevocation.status !== "REVOKED" ||
      !repeatedRevocation.alreadyRevoked
    ) {
      throw new Error("Repeated revocation was not idempotent.");
    }

    console.info("PASS: una segunda revocación no altera el resultado.");

    console.info("\n===== VERIFICANDO RENOVACION DE CREDENCIAL =====");

    const replacement = await provisioningService.provision({
      homeId,
      deviceId,
      name: "Replacement Integration Credential",
    });

    credentialIds.add(replacement.credentialId);

    replacementDeviceClient = createDeviceClient(
      replacement.mqttUsername,
      replacement.mqttPassword,
      replacement.mqttClientId,
    );

    await waitForConnection(
      replacementDeviceClient,
      "replacement device credential",
    );

    console.info("PASS: se creó una nueva credencial.");
    console.info("PASS: el dispositivo volvió a autenticarse con la credencial nueva.");

    const replacementRows = await db
      .select({
        id: deviceCredentials.id,
        provisioningStatus: deviceCredentials.provisioningStatus,
      })
      .from(deviceCredentials)
      .where(eq(deviceCredentials.deviceId, deviceId));

    const activeRows = replacementRows.filter(
      (row) => row.provisioningStatus === "ACTIVE",
    );

    const revokedRows = replacementRows.filter(
      (row) => row.provisioningStatus === "REVOKED",
    );

    if (
      activeRows.length !== 1 ||
      revokedRows.length !== 1
    ) {
      throw new Error(
        "Unexpected credential lifecycle after replacement.",
      );
    }

    console.info("PASS: existe una credencial REVOKED y una ACTIVE.");

    console.info("\nTODAS LAS PRUEBAS DE REVOCACION SUPERADAS.");
  } finally {
    for (const client of [
      activeDeviceClient,
      replacementDeviceClient,
    ]) {
      if (client) {
        await client.endAsync(false).catch((error: unknown) => {
          cleanupWarnings.push(
            `Unable to close a temporary device connection: ${errorMessage(error)}`,
          );
        });
      }
    }

    let brokerCleanupConfirmed = true;

    for (const credentialId of credentialIds) {
      try {
        await connections.dynamicSecurity.deleteClient(credentialId);
        console.info(`Identidad MQTT temporal eliminada: ${credentialId}`);
      } catch (error) {
        if (
          error instanceof DynamicSecurityCommandError &&
          error.message.includes("Client not found")
        ) {
          continue;
        }

        brokerCleanupConfirmed = false;

        cleanupWarnings.push(
          `Unable to confirm removal of MQTT identity ${credentialId}: ${errorMessage(error)}`,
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
          `Unable to remove temporary database records: ${errorMessage(error)}`,
        );
      }
    } else if (fixtureCreated) {
      cleanupWarnings.push(
        "Database fixture retained because MQTT identity cleanup could not be confirmed.",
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
