import { spawn, type ChildProcess } from "node:child_process";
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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "Unknown error";
}

function isMissingClient(error: unknown): boolean {
  return (
    error instanceof DynamicSecurityCommandError &&
    /client not found/i.test(error.message)
  );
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

async function waitForText(
  readOutput: () => string,
  child: ChildProcess,
  expected: string,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    if (readOutput().includes(expected)) return;

    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(
        `Backend exited before '${expected}'. Output:\n${readOutput()}`,
      );
    }

    await sleep(200);
  }

  throw new Error(
    `Timed out waiting for '${expected}'. Output:\n${readOutput()}`,
  );
}

async function waitForBackendExit(
  child: ChildProcess,
): Promise<number | null> {
  if (child.exitCode !== null) {
    return child.exitCode;
  }

  return new Promise<number | null>((resolve, reject) => {
    const timeout = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("Backend did not stop within 10 seconds."));
    }, 10_000);

    child.once("close", (code) => {
      clearTimeout(timeout);
      resolve(code);
    });

    child.kill("SIGTERM");
  });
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

  const userId = randomUUID();
  const homeId = randomUUID();
  const spaceId = randomUUID();
  const deviceId = randomUUID();
  const credentialId = randomUUID();

  const mqttPassword = randomBytes(32).toString("base64url");

  let fixtureCreated = false;
  let identityMayExist = false;
  let brokerAbsenceConfirmed = false;
  let backendProcess: ChildProcess | undefined;
  let mqttConnections:
    | ReturnType<typeof createMqttConnections>
    | undefined;

  let childOutput = "";
  const cleanupWarnings: string[] = [];

  try {
    console.info("===== VERIFICANDO BASE DE PRUEBA =====");
    await pool.query("SELECT 1");
    console.info(`PASS: PostgreSQL disponible (${env.DATABASE_NAME}).`);

    console.info("\n===== CREANDO CREDENCIAL PENDIENTE =====");

    const staleDate = new Date(Date.now() - 120_000);

    await db.transaction(async (transaction) => {
      await transaction.insert(users).values({
        id: userId,
        email: `automatic-reconciliation-${userId}@example.invalid`,
        passwordHash: createHash("sha256")
          .update(randomBytes(32))
          .digest("hex"),
        displayName: "Automatic Reconciliation Test",
      });

      await transaction.insert(homes).values({
        id: homeId,
        name: `Automatic Test ${userId.slice(0, 8)}`,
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
        name: `Automatic Room ${userId.slice(0, 8)}`,
      });

      await transaction.insert(devices).values({
        id: deviceId,
        homeId,
        currentSpaceId: spaceId,
        deviceKey: `AUTO-RECON-${deviceId}`,
        name: "Automatic Reconciliation Test Device",
        status: "OFFLINE",
      });

      await transaction.insert(deviceCredentials).values({
        id: credentialId,
        homeId,
        deviceId,
        name: "Automatic Reconciliation Test Credential",
        tokenHash: createHash("sha256")
          .update(mqttPassword, "utf8")
          .digest("hex"),
        provisioningStatus: "PENDING",
        updatedAt: staleDate,
      });
    });

    fixtureCreated = true;

    console.info("PASS: dispositivo y credencial PENDING creados.");
    console.info("PASS: la credencial tiene más de dos minutos de antigüedad.");

    console.info("\n===== CREANDO IDENTIDAD EN MOSQUITTO =====");

    mqttConnections = createMqttConnections(loggerOwner.log);

    await Promise.all([
      waitForConnection(mqttConnections.backend, "backend"),
      waitForConnection(mqttConnections.provisioner, "provisioner"),
    ]);

    identityMayExist = true;

    await mqttConnections.dynamicSecurity.createClient({
      username: credentialId,
      password: mqttPassword,
      clientId: deviceId,
      roleName: "homelab_device_role",
      rolePriority: 10,
    });

    console.info("PASS: identidad MQTT temporal creada.");

    await mqttConnections.close();
    mqttConnections = undefined;

    console.info("PASS: conexiones de preparación cerradas.");

    console.info("\n===== INICIANDO BACKEND INDEPENDIENTE =====");

    backendProcess = spawn(
      process.execPath,
      ["dist/server.js"],
      {
        cwd: process.cwd(),
        env: {
          ...process.env,
          NODE_ENV: "test",
          HOST: "127.0.0.1",
          PORT: "3101",
          DATABASE_NAME: "homelab_migration_test",
          RECONCILIATION_ENABLED: "true",
          RECONCILIATION_INTERVAL_MS: "5000",
          RECONCILIATION_STALE_AFTER_MS: "30000",
          RECONCILIATION_BATCH_SIZE: "10",
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );

    backendProcess.stdout?.on("data", (chunk: Buffer) => {
      const value = chunk.toString("utf8");
      childOutput += value;
      process.stdout.write(value);
    });

    backendProcess.stderr?.on("data", (chunk: Buffer) => {
      const value = chunk.toString("utf8");
      childOutput += value;
      process.stderr.write(value);
    });

    await waitForText(
      () => childOutput,
      backendProcess,
      "Device credential reconciliation runner started",
      20_000,
    );

    console.info("PASS: backend iniciado y reconciliador activo.");

    console.info("\n===== ESPERANDO RECONCILIACION AUTOMATICA =====");

    const deadline = Date.now() + 30_000;
    let finalStatus: string | undefined;
    let finalError: string | null | undefined;

    while (Date.now() < deadline) {
      const [credential] = await db
        .select({
          provisioningStatus: deviceCredentials.provisioningStatus,
          provisioningError: deviceCredentials.provisioningError,
        })
        .from(deviceCredentials)
        .where(eq(deviceCredentials.id, credentialId));

      finalStatus = credential?.provisioningStatus;
      finalError = credential?.provisioningError;

      if (finalStatus === "FAILED") {
        break;
      }

      if (
        backendProcess.exitCode !== null ||
        backendProcess.signalCode !== null
      ) {
        throw new Error(
          `Backend exited before reconciliation. Output:\n${childOutput}`,
        );
      }

      await sleep(250);
    }

    if (finalStatus !== "FAILED") {
      throw new Error(
        `Automatic reconciliation did not mark the credential FAILED. Last status: ${finalStatus}`,
      );
    }

    if (!finalError?.includes("Stale PENDING credential reconciled")) {
      throw new Error(
        "The credential was FAILED for an unexpected reason.",
      );
    }

    if (!childOutput.includes("Device credential reconciliation completed")) {
      throw new Error(
        "Backend did not log a completed reconciliation run.",
      );
    }

    console.info("PASS: el backend detectó la credencial antigua.");
    console.info("PASS: la credencial pasó automáticamente a FAILED.");
    console.info("PASS: el backend registró la reconciliación.");

    console.info("\n===== DETENIENDO BACKEND =====");

    const exitCode = await waitForBackendExit(backendProcess);

    if (exitCode !== 0) {
      throw new Error(`Backend shutdown returned exit code ${exitCode}.`);
    }

    if (!childOutput.includes("Device credential reconciliation runner stopped")) {
      throw new Error("Runner did not confirm graceful shutdown.");
    }

    if (!childOutput.includes("MQTT connections closed")) {
      throw new Error("MQTT connections were not confirmed closed.");
    }

    console.info("PASS: backend terminó con código 0.");
    console.info("PASS: reconciliador detenido ordenadamente.");
    console.info("PASS: conexiones MQTT cerradas.");

    backendProcess = undefined;

    console.info("\n===== VERIFICANDO ELIMINACION EN MOSQUITTO =====");

    mqttConnections = createMqttConnections(loggerOwner.log);

    await Promise.all([
      waitForConnection(mqttConnections.backend, "backend verification"),
      waitForConnection(mqttConnections.provisioner, "provisioner verification"),
    ]);

    let identityExists = false;

    try {
      await mqttConnections.dynamicSecurity.getClient(credentialId);
      identityExists = true;
    } catch (error) {
      if (!isMissingClient(error)) {
        throw error;
      }
    }

    if (identityExists) {
      throw new Error(
        "The automatic reconciler did not remove the MQTT identity.",
      );
    }

    brokerAbsenceConfirmed = true;

    console.info("PASS: la identidad MQTT fue eliminada automáticamente.");

    await mqttConnections.close();
    mqttConnections = undefined;

    console.info("\nAUTOMATIC RECONCILIATION TEST PASSED.");
  } finally {
    if (backendProcess) {
      try {
        await waitForBackendExit(backendProcess);
      } catch (error) {
        cleanupWarnings.push(errorMessage(error));
      }
    }

    if (mqttConnections) {
      await mqttConnections.close().catch((error: unknown) => {
        cleanupWarnings.push(
          `Unable to close MQTT connections: ${errorMessage(error)}`,
        );
      });
      mqttConnections = undefined;
    }

    // Si la prueba falló antes de confirmar la eliminación,
    // intentamos retirar la identidad para no dejar restos.
    if (identityMayExist && !brokerAbsenceConfirmed) {
      try {
        const cleanupConnections = createMqttConnections(loggerOwner.log);

        await Promise.all([
          waitForConnection(cleanupConnections.backend, "cleanup backend"),
          waitForConnection(cleanupConnections.provisioner, "cleanup provisioner"),
        ]);

        try {
          await cleanupConnections.dynamicSecurity.getClient(credentialId);
          await cleanupConnections.dynamicSecurity.deleteClient(credentialId);
        } catch (error) {
          if (!isMissingClient(error)) {
            throw error;
          }
        }

        brokerAbsenceConfirmed = true;
        await cleanupConnections.close();
      } catch (error) {
        cleanupWarnings.push(
          `Could not confirm MQTT identity cleanup: ${errorMessage(error)}`,
        );
      }
    }

    if (fixtureCreated && brokerAbsenceConfirmed) {
      try {
        await db.transaction(async (transaction) => {
          await transaction
            .delete(deviceCredentials)
            .where(eq(deviceCredentials.id, credentialId));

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
        "Database fixture retained because MQTT identity cleanup could not be confirmed.",
      );
    }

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
