import { createHash, randomBytes, randomUUID } from "node:crypto";

import { eq, inArray } from "drizzle-orm";
import Fastify from "fastify";

import { env } from "../config/env.js";
import { db, pool } from "../database/client.js";

import { users } from "../database/schema/users.js";
import {
  homes,
  homeMemberships,
} from "../database/schema/homes.js";
import { spaces } from "../database/schema/spaces.js";
import { devices } from "../database/schema/devices.js";
import {
  deviceCredentials,
} from "../database/schema/device-credentials.js";

import {
  createMqttConnections,
} from "../messaging/mqtt/connections.js";

import {
  DynamicSecurityCommandError,
} from "../messaging/mqtt/dynamic-security-client.js";

import {
  PostgresDeviceCredentialRepository,
} from "../infrastructure/database/postgres-device-credential-repository.js";

import {
  MosquittoDeviceIdentityProvisioner,
} from "../infrastructure/messaging/mosquitto-device-identity-provisioner.js";

import {
  DeviceCredentialReconciliationService,
} from "../application/devices/device-credential-reconciliation-service.js";

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "Unknown error";
}

function isMissingBrokerClient(error: unknown): boolean {
  return (
    error instanceof DynamicSecurityCommandError &&
    /client not found/i.test(error.message)
  );
}

async function waitForConnection(
  client: ReturnType<typeof createMqttConnections>["backend"],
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

async function expectBrokerClientMissing(
  dynamicSecurity: ReturnType<typeof createMqttConnections>["dynamicSecurity"],
  username: string,
): Promise<void> {
  let clientExists = false;

  try {
    await dynamicSecurity.getClient(username);
    clientExists = true;
  } catch (error) {
    if (!isMissingBrokerClient(error)) {
      throw error;
    }
  }

  if (clientExists) {
    throw new Error(
      `MQTT identity ${username} still exists after reconciliation.`,
    );
  }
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

  const fixtures = [
    {
      deviceId: randomUUID(),
      spaceId: randomUUID(),
      credentialId: randomUUID(),
      name: "PENDING_WITH_BROKER_IDENTITY",
      status: "PENDING" as const,
      createBrokerIdentity: true,
    },
    {
      deviceId: randomUUID(),
      spaceId: randomUUID(),
      credentialId: randomUUID(),
      name: "PENDING_WITHOUT_BROKER_IDENTITY",
      status: "PENDING" as const,
      createBrokerIdentity: false,
    },
    {
      deviceId: randomUUID(),
      spaceId: randomUUID(),
      credentialId: randomUUID(),
      name: "REVOKING_WITH_ENABLED_BROKER_IDENTITY",
      status: "REVOKING" as const,
      createBrokerIdentity: true,
    },
    {
      deviceId: randomUUID(),
      spaceId: randomUUID(),
      credentialId: randomUUID(),
      name: "RECOVERED_RECONCILING_PENDING",
      status: "RECONCILING_PENDING" as const,
      createBrokerIdentity: true,
    },
    {
      deviceId: randomUUID(),
      spaceId: randomUUID(),
      credentialId: randomUUID(),
      name: "RECOVERED_RECONCILING_REVOKING",
      status: "RECONCILING_REVOKING" as const,
      createBrokerIdentity: true,
    },
  ] as const;

  const mqttIdentities = new Set<string>();

  let fixtureCreated = false;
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

    console.info("\n===== CREANDO DATOS TEMPORALES =====");

    await db.transaction(async (transaction) => {
      await transaction.insert(users).values({
        id: userId,
        email: `reconciliation-${userId}@example.invalid`,
        passwordHash: createHash("sha256")
          .update(randomBytes(32))
          .digest("hex"),
        displayName: "Reconciliation Integration Test",
      });

      await transaction.insert(homes).values({
        id: homeId,
        name: `Reconciliation Test ${userId.slice(0, 8)}`,
        timezone: "Etc/UTC",
      });

      await transaction.insert(homeMemberships).values({
        homeId,
        userId,
        role: "OWNER",
        status: "ACTIVE",
      });

      for (const fixture of fixtures) {
        await transaction.insert(spaces).values({
          id: fixture.spaceId,
          homeId,
          name: `${fixture.name}-${fixture.deviceId.slice(0, 8)}`,
        });

        await transaction.insert(devices).values({
          id: fixture.deviceId,
          homeId,
          currentSpaceId: fixture.spaceId,
          deviceKey: `RECON-${fixture.deviceId}`,
          name: fixture.name,
          status: "OFFLINE",
        });
      }

      const staleDate = new Date(Date.now() - 120_000);

      for (const fixture of fixtures) {
        const simulatedPassword = randomBytes(32).toString("base64url");

        await transaction.insert(deviceCredentials).values({
          id: fixture.credentialId,
          homeId,
          deviceId: fixture.deviceId,
          name: fixture.name,
          tokenHash: createHash("sha256")
            .update(simulatedPassword, "utf8")
            .digest("hex"),
          provisioningStatus: fixture.status,
          updatedAt: staleDate,
        });
      }
    });

    fixtureCreated = true;

    console.info(`PASS: ${fixtures.length} dispositivos y credenciales temporales creados.`);

    console.info("\n===== CREANDO IDENTIDADES MQTT SIMULADAS =====");

    for (const fixture of fixtures) {
      if (!fixture.createBrokerIdentity) {
        continue;
      }

      // Se registra antes del llamado para poder limpiar también
      // una identidad creada cuyo resultado no llegue a confirmarse.
      mqttIdentities.add(fixture.credentialId);

      await connections.dynamicSecurity.createClient({
        username: fixture.credentialId,
        password: randomBytes(32).toString("base64url"),
        clientId: fixture.deviceId,
        roleName: "homelab_device_role",
        rolePriority: 10,
      });

      console.info(`PASS: identidad creada para ${fixture.name}.`);
    }

    console.info("\n===== INICIALIZANDO RECONCILIACION =====");

    const repository = new PostgresDeviceCredentialRepository(db);

    const identityProvisioner =
      new MosquittoDeviceIdentityProvisioner(
        connections.dynamicSecurity,
      );

    const reconciliationServices = [1, 2].map(
      () =>
        new DeviceCredentialReconciliationService(
          repository,
          identityProvisioner,
          {
            staleAfterMs: 30_000,
            batchSize: 3,
          },
        ),
    );

    console.info("PASS: dos instancias independientes inicializadas.");

    console.info("\\n===== EJECUTANDO RECONCILIADORES EN PARALELO =====");

    const concurrentResults = await Promise.all(
      reconciliationServices.map((service) => service.reconcile()),
    );

    const claimedCredentialIds = concurrentResults.flatMap(
      (result) => result.claimedCredentialIds,
    );

    const result = {
      scanned: concurrentResults.reduce(
        (total, item) => total + item.scanned,
        0,
      ),
      failedProvisionings: concurrentResults.reduce(
        (total, item) => total + item.failedProvisionings,
        0,
      ),
      completedRevocations: concurrentResults.reduce(
        (total, item) => total + item.completedRevocations,
        0,
      ),
      failures: concurrentResults.flatMap((item) => item.failures),
    };

    if (result.scanned !== fixtures.length) {
      throw new Error(
        `Expected ${fixtures.length} claimed credentials, found ${result.scanned}.`,
      );
    }

    if (new Set(claimedCredentialIds).size !== claimedCredentialIds.length) {
      throw new Error(
        "A credential was claimed more than once by concurrent workers.",
      );
    }

    console.info(
      "PASS: credenciales reclamadas sin duplicaciones:",
      claimedCredentialIds.length,
    );

    console.info(
      "Registros reclamados por worker:",
      concurrentResults.map((item) => item.scanned),
    );

    console.info("Total de registros:", result.scanned);
    console.info(
      "Aprovisionamientos fallidos y cerrados:",
      result.failedProvisionings,
    );
    console.info(
      "Revocaciones completadas:",
      result.completedRevocations,
    );
    console.info("Errores:", result.failures.length);

    console.info("\n===== VERIFICANDO POSTGRESQL =====");

    const credentialRows = await db
      .select({
        id: deviceCredentials.id,
        provisioningStatus: deviceCredentials.provisioningStatus,
        provisioningError: deviceCredentials.provisioningError,
        revokedAt: deviceCredentials.revokedAt,
      })
      .from(deviceCredentials)
      .where(
        inArray(
          deviceCredentials.id,
          fixtures.map((fixture) => fixture.credentialId),
        ),
      );

    const credentialsById = new Map(
      credentialRows.map((row) => [row.id, row]),
    );

    const pendingWithIdentity = credentialsById.get(
      fixtures[0].credentialId,
    );

    const pendingWithoutIdentity = credentialsById.get(
      fixtures[1].credentialId,
    );

    const revokingWithIdentity = credentialsById.get(
      fixtures[2].credentialId,
    );

    const recoveredPending = credentialsById.get(
      fixtures[3].credentialId,
    );

    const recoveredRevoking = credentialsById.get(
      fixtures[4].credentialId,
    );

    if (
      pendingWithIdentity?.provisioningStatus !== "FAILED" ||
      pendingWithoutIdentity?.provisioningStatus !== "FAILED" ||
      recoveredPending?.provisioningStatus !== "FAILED"
    ) {
      throw new Error(
        "PENDING or RECONCILING_PENDING credentials were not reconciled to FAILED.",
      );
    }

    console.info(
      "PASS: dos PENDING y un RECONCILING_PENDING terminaron en FAILED.",
    );

    if (
      revokingWithIdentity?.provisioningStatus !== "REVOKED" ||
      revokingWithIdentity.revokedAt === null ||
      recoveredRevoking?.provisioningStatus !== "REVOKED" ||
      recoveredRevoking.revokedAt === null
    ) {
      throw new Error(
        "REVOKING or RECONCILING_REVOKING credentials were not reconciled to REVOKED.",
      );
    }

    console.info(
      "PASS: un REVOKING y un RECONCILING_REVOKING terminaron en REVOKED.",
    );

    console.info("PASS: fechas de revocación registradas.");

    if (result.failures.length > 0) {
      throw new Error(
        `Reconciliation reported ${result.failures.length} failures.`,
      );
    }

    console.info("\n===== VERIFICANDO MOSQUITTO =====");

    await expectBrokerClientMissing(
      connections.dynamicSecurity,
      fixtures[0].credentialId,
    );

    console.info("PASS: identidad huérfana eliminada del broker.");

    await expectBrokerClientMissing(
      connections.dynamicSecurity,
      fixtures[1].credentialId,
    );

    console.info("PASS: identidad inexistente tratada correctamente.");

    const disabledClient =
      await connections.dynamicSecurity.getClient(
        fixtures[2].credentialId,
      );

    if (!disabledClient.disabled) {
      throw new Error(
        "REVOKING identity remains enabled in Mosquitto.",
      );
    }

    console.info("PASS: identidad REVOKING deshabilitada en Mosquitto.");

    await expectBrokerClientMissing(
      connections.dynamicSecurity,
      fixtures[3].credentialId,
    );

    console.info(
      "PASS: identidad RECONCILING_PENDING eliminada del broker.",
    );

    const recoveredDisabledClient =
      await connections.dynamicSecurity.getClient(
        fixtures[4].credentialId,
      );

    if (!recoveredDisabledClient.disabled) {
      throw new Error(
        "Recovered RECONCILING_REVOKING identity remains enabled.",
      );
    }

    console.info(
      "PASS: identidad RECONCILING_REVOKING deshabilitada.",
    );


    console.info("\nTODAS LAS PRUEBAS DE RECONCILIACION SUPERADAS.");
  } finally {
    let brokerCleanupConfirmed = true;

    for (const username of mqttIdentities) {
      try {
        await connections.dynamicSecurity.deleteClient(username);
        console.info(`Identidad temporal eliminada: ${username}`);
      } catch (error) {
        if (isMissingBrokerClient(error)) {
          continue;
        }

        brokerCleanupConfirmed = false;

        cleanupWarnings.push(
          `Unable to remove MQTT identity ${username}: ${errorMessage(error)}`,
        );
      }
    }

    if (fixtureCreated && brokerCleanupConfirmed) {
      try {
        await db.transaction(async (transaction) => {
          await transaction
            .delete(deviceCredentials)
            .where(
              inArray(
                deviceCredentials.id,
                fixtures.map((fixture) => fixture.credentialId),
              ),
            );

          await transaction
            .delete(devices)
            .where(
              inArray(
                devices.id,
                fixtures.map((fixture) => fixture.deviceId),
              ),
            );

          await transaction
            .delete(spaces)
            .where(
              inArray(
                spaces.id,
                fixtures.map((fixture) => fixture.spaceId),
              ),
            );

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
          `Unable to remove temporary database fixtures: ${errorMessage(error)}`,
        );
      }
    } else if (fixtureCreated) {
      cleanupWarnings.push(
        "Database fixtures retained because MQTT cleanup could not be confirmed.",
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
