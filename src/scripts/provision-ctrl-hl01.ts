import { createHash } from "node:crypto";

import {
  chmod,
  lstat,
  mkdir,
  open,
  readFile,
  rm,
} from "node:fs/promises";

import { homedir } from "node:os";
import { join } from "node:path";

import {
  and,
  eq,
  inArray,
  isNull,
  sql,
} from "drizzle-orm";

import Fastify from "fastify";
import { connect, type MqttClient } from "mqtt";

import { env } from "../config/env.js";
import { db, pool } from "../database/client.js";

import { homes } from "../database/schema/homes.js";
import { spaces } from "../database/schema/spaces.js";
import {
  devices,
  type DeviceTelemetrySource,
} from "../database/schema/devices.js";

import {
  capabilityTypes,
  deviceCapabilities,
  deviceCapabilityStates,
} from "../database/schema/capabilities.js";

import {
  deviceCredentials,
} from "../database/schema/device-credentials.js";

import {
  createMqttConnections,
} from "../messaging/mqtt/connections.js";

import {
  PostgresDeviceCredentialRepository,
} from "../infrastructure/database/postgres-device-credential-repository.js";

import {
  MosquittoDeviceIdentityProvisioner,
} from "../infrastructure/messaging/mosquitto-device-identity-provisioner.js";

import {
  DeviceProvisioningError,
  DeviceProvisioningService,
} from "../application/devices/device-provisioning-service.js";

import {
  DeviceCredentialRevocationService,
} from "../application/devices/device-credential-revocation-service.js";

// -----------------------------------------------------------------------------
// Identidad y ubicación del dispositivo
// -----------------------------------------------------------------------------

const HOME_ID = "a1117a25-4c39-4aac-9e0f-85dbb01fe479";
const HOME_NAME = "mitre6510";

const SPACE_NAME = "Laboratorio CTRL-HL01";

const DEVICE_KEY = "CTRL-HL01";
const DEVICE_NAME = "CTRL-HL01";
const DEVICE_MODEL = "CTRL-HL01 Native Linux Simulator";
const DEVICE_PROTOCOL_VERSION = "2";

const CREDENTIAL_NAME = "CTRL-HL01 MQTT";

// -----------------------------------------------------------------------------
// Almacenamiento privado de credenciales
// -----------------------------------------------------------------------------

const CREDENTIAL_DIRECTORY = join(
  homedir(),
  ".config",
  "homelab",
  "devices",
);

const CREDENTIAL_FILE = join(
  CREDENTIAL_DIRECTORY,
  "ctrl-hl01.json",
);

const LOCK_FILE = join(
  CREDENTIAL_DIRECTORY,
  "ctrl-hl01.provision.lock",
);

interface StoredDeviceCredential {
  schemaVersion: 1;
  credentialId: string;
  homeId: string;
  deviceId: string;
  deviceKey: string;
  mqttUsername: string;
  mqttPassword: string;
  mqttClientId: string;
  createdAt: string;
}

function isRecord(
  value: unknown,
): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value)
  );
}

function hasErrorCode(
  error: unknown,
  code: string,
): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === code
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error
    ? error.message
    : "Error desconocido";
}

async function readStoredCredential():
Promise<StoredDeviceCredential | null> {
  try {
    const metadata = await lstat(CREDENTIAL_FILE);

    if (!metadata.isFile() || metadata.isSymbolicLink()) {
      throw new Error(
        "El archivo de credenciales existe, pero no es un archivo regular.",
      );
    }

    // Restringe los permisos incluso si el archivo fue creado previamente.
    await chmod(CREDENTIAL_FILE, 0o600);

    const raw = await readFile(CREDENTIAL_FILE, "utf8");
    const parsed: unknown = JSON.parse(raw);

    if (
      !isRecord(parsed) ||
      parsed.schemaVersion !== 1 ||
      typeof parsed.credentialId !== "string" ||
      typeof parsed.homeId !== "string" ||
      typeof parsed.deviceId !== "string" ||
      typeof parsed.deviceKey !== "string" ||
      typeof parsed.mqttUsername !== "string" ||
      typeof parsed.mqttPassword !== "string" ||
      typeof parsed.mqttClientId !== "string" ||
      typeof parsed.createdAt !== "string"
    ) {
      throw new Error(
        "El archivo de credenciales tiene un formato inválido. No será sobrescrito.",
      );
    }

    return {
      schemaVersion: 1,
      credentialId: parsed.credentialId,
      homeId: parsed.homeId,
      deviceId: parsed.deviceId,
      deviceKey: parsed.deviceKey,
      mqttUsername: parsed.mqttUsername,
      mqttPassword: parsed.mqttPassword,
      mqttClientId: parsed.mqttClientId,
      createdAt: parsed.createdAt,
    };
  } catch (error) {
    if (hasErrorCode(error, "ENOENT")) {
      return null;
    }

    throw error;
  }
}

async function writeStoredCredential(
  credential: StoredDeviceCredential,
): Promise<void> {
  let fileHandle:
    Awaited<ReturnType<typeof open>> | undefined;
  let createdFile = false;

  try {
    fileHandle = await open(
      CREDENTIAL_FILE,
      "wx",
      0o600,
    );

    createdFile = true;

    await fileHandle.writeFile(
      `${JSON.stringify(credential, null, 2)}\n`,
      "utf8",
    );

    await fileHandle.sync();
    await fileHandle.close();
    fileHandle = undefined;

    await chmod(CREDENTIAL_FILE, 0o600);
  } catch (error) {
    if (fileHandle) {
      await fileHandle.close().catch(() => undefined);
    }

    if (createdFile) {
      await rm(CREDENTIAL_FILE, { force: true }).catch(
        () => undefined,
      );
    }

    throw error;
  }
}

// -----------------------------------------------------------------------------
// Catálogo de capacidades requeridas por CTRL-HL01
// -----------------------------------------------------------------------------

const REQUIRED_CAPABILITIES = [
  {
    code: "TEMPERATURE",
    dataType: "NUMBER",
  },
  {
    code: "HUMIDITY",
    dataType: "NUMBER",
  },
  {
    code: "TEMPERATURE_VALID",
    dataType: "BOOLEAN",
  },
  {
    code: "HUMIDITY_VALID",
    dataType: "BOOLEAN",
  },
  {
    code: "SENSOR_COMMUNICATION_AVAILABLE",
    dataType: "BOOLEAN",
  },
  {
    code: "ACTUATOR_FAULT",
    dataType: "BOOLEAN",
  },
  {
    code: "TARGET_TEMPERATURE",
    dataType: "NUMBER",
  },
  {
    code: "THERMOSTAT_MODE",
    dataType: "STRING",
  },
  {
    code: "THERMOSTAT_STATE",
    dataType: "STRING",
  },
  {
    code: "RELAY_OUTPUT",
    dataType: "BOOLEAN",
  },
  {
    code: "RELAY_CONTROL",
    dataType: "BOOLEAN",
  },
  {
    code: "ELECTRIC_POWER",
    dataType: "NUMBER",
  },
  {
    code: "ELECTRIC_ENERGY",
    dataType: "NUMBER",
  },
] as const;

// -----------------------------------------------------------------------------
// Conexión MQTT
// -----------------------------------------------------------------------------

async function waitForConnection(
  client: MqttClient,
  identity: string,
): Promise<void> {
  if (client.connected) {
    return;
  }

  await new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => {
      cleanup();
      reject(
        new Error(`Tiempo de espera agotado: ${identity}`),
      );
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

async function verifyDeviceMqttAuthentication(
  credential: StoredDeviceCredential,
): Promise<void> {
  const client = connect({
    host: env.MQTT_HOST,
    port: env.MQTT_PORT,
    protocol: "mqtt",
    protocolVersion: 4,

    username: credential.mqttUsername,
    password: credential.mqttPassword,
    clientId: credential.mqttClientId,

    clean: true,
    keepalive: 30,

    connectTimeout: env.MQTT_CONNECT_TIMEOUT_MS,
    reconnectPeriod: 0,
  });

  client.on("error", (error) => {
    console.error(
      "Error de autenticación MQTT del dispositivo:",
      error.message,
    );
  });

  try {
    await waitForConnection(client, "CTRL-HL01");

    console.info(
      "PASS: CTRL-HL01 se autenticó correctamente en Mosquitto.",
    );

    const commandsTopic =
      `homelab/v1/devices/${credential.deviceId}/commands`;

    const grants = await client.subscribeAsync(
      commandsTopic,
      { qos: 1 },
    );

    if (
      grants.length === 0 ||
      grants.some((grant) => grant.qos === 128)
    ) {
      throw new Error(
        "Mosquitto rechazó la suscripción del dispositivo a su topic de comandos.",
      );
    }

    console.info(
      "PASS: ACL MQTT permite suscribirse al topic de comandos propio.",
    );
  } finally {
    await client.endAsync(false);
  }
}

// -----------------------------------------------------------------------------
// Registro idempotente de espacio, dispositivo y capacidades
// -----------------------------------------------------------------------------

async function ensureDeviceResources(): Promise<{
  spaceId: string;
  deviceId: string;
}> {
  return db.transaction(async (transaction) => {
    const [home] = await transaction
      .select({
        id: homes.id,
        name: homes.name,
      })
      .from(homes)
      .where(
        and(
          eq(homes.id, HOME_ID),
          eq(homes.name, HOME_NAME),
          isNull(homes.deletedAt),
        ),
      )
      .limit(1);

    if (!home) {
      throw new Error(
        "No se encontró la vivienda activa esperada. No se crearán recursos.",
      );
    }

    // Espacio: reutilizar si ya existe con el mismo nombre.
    const [existingSpace] = await transaction
      .select({
        id: spaces.id,
      })
      .from(spaces)
      .where(
        and(
          eq(spaces.homeId, HOME_ID),
          sql`lower(${spaces.name}) = ${SPACE_NAME.toLowerCase()}`,
          isNull(spaces.deletedAt),
        ),
      )
      .limit(1);

    let spaceId: string;

    if (existingSpace) {
      spaceId = existingSpace.id;
      console.info("PASS: se reutilizará el espacio existente.");
    } else {
      const [createdSpace] = await transaction
        .insert(spaces)
        .values({
          homeId: HOME_ID,
          name: SPACE_NAME,
          description: "Entorno de pruebas del controlador CTRL-HL01.",
        })
        .returning({
          id: spaces.id,
        });

      if (!createdSpace) {
        throw new Error("No se pudo crear el espacio.");
      }

      spaceId = createdSpace.id;
      console.info("PASS: espacio creado.");
    }

    // Dispositivo: no modificar silenciosamente una identidad existente.
    const [existingDevice] = await transaction
      .select({
        id: devices.id,
        name: devices.name,
        currentSpaceId: devices.currentSpaceId,
        model: devices.model,
        protocolVersion: devices.protocolVersion,
        telemetrySource: devices.telemetrySource,
      })
      .from(devices)
      .where(
        and(
          eq(devices.homeId, HOME_ID),
          eq(devices.deviceKey, DEVICE_KEY),
          isNull(devices.deletedAt),
        ),
      )
      .limit(1);

    let deviceId: string;

    if (existingDevice) {
      const compatible =
        existingDevice.name === DEVICE_NAME &&
        existingDevice.currentSpaceId === spaceId &&
        existingDevice.model === DEVICE_MODEL &&
        existingDevice.protocolVersion === DEVICE_PROTOCOL_VERSION &&
        existingDevice.telemetrySource === "SIMULATED";

      if (!compatible) {
        throw new Error(
          "Ya existe CTRL-HL01, pero su configuración no coincide. No se modificó el dispositivo.",
        );
      }

      deviceId = existingDevice.id;
      console.info("PASS: se reutilizará el dispositivo existente.");
    } else {
      const [createdDevice] = await transaction
        .insert(devices)
        .values({
          homeId: HOME_ID,
          currentSpaceId: spaceId,
          deviceKey: DEVICE_KEY,
          name: DEVICE_NAME,
          model: DEVICE_MODEL,
          protocolVersion: DEVICE_PROTOCOL_VERSION,
          telemetrySource: "SIMULATED" satisfies DeviceTelemetrySource,
          status: "OFFLINE",
        })
        .returning({
          id: devices.id,
        });

      if (!createdDevice) {
        throw new Error("No se pudo crear CTRL-HL01.");
      }

      deviceId = createdDevice.id;
      console.info("PASS: dispositivo creado como SIMULATED.");
    }

    // Confirmar que las definiciones requeridas existen y tienen el tipo esperado.
    const requiredCodes = REQUIRED_CAPABILITIES.map(
      (capability) => capability.code,
    );

    const catalog = await transaction
      .select({
        code: capabilityTypes.code,
        dataType: capabilityTypes.dataType,
      })
      .from(capabilityTypes)
      .where(inArray(capabilityTypes.code, requiredCodes));

    for (const required of REQUIRED_CAPABILITIES) {
      const definition = catalog.find(
        (item) => item.code === required.code,
      );

      if (!definition) {
        throw new Error(
          `Falta la capacidad ${required.code} en el catálogo.`,
        );
      }

      if (definition.dataType !== required.dataType) {
        throw new Error(
          `Tipo incompatible en el catálogo para ${required.code}.`,
        );
      }
    }

    // Crear las capacidades faltantes y sus estados iniciales vacíos.
    // El primer mensaje MQTT aportará los valores reportados reales.
    for (const required of REQUIRED_CAPABILITIES) {
      const [existingCapability] = await transaction
        .select({
          id: deviceCapabilities.id,
          enabled: deviceCapabilities.enabled,
        })
        .from(deviceCapabilities)
        .where(
          and(
            eq(deviceCapabilities.homeId, HOME_ID),
            eq(deviceCapabilities.deviceId, deviceId),
            eq(deviceCapabilities.capabilityTypeCode, required.code),
            eq(deviceCapabilities.instanceKey, "default"),
            isNull(deviceCapabilities.deletedAt),
          ),
        )
        .limit(1);

      let capabilityId: string;

      if (existingCapability) {
        if (!existingCapability.enabled) {
          throw new Error(
            `La capacidad ${required.code} existe, pero está deshabilitada.`,
          );
        }

        capabilityId = existingCapability.id;
      } else {
        const [createdCapability] = await transaction
          .insert(deviceCapabilities)
          .values({
            homeId: HOME_ID,
            deviceId,
            capabilityTypeCode: required.code,
            instanceKey: "default",
            enabled: true,
          })
          .returning({
            id: deviceCapabilities.id,
          });

        if (!createdCapability) {
          throw new Error(
            `No se pudo crear la capacidad ${required.code}.`,
          );
        }

        capabilityId = createdCapability.id;
      }

      await transaction
        .insert(deviceCapabilityStates)
        .values({
          capabilityId,
          homeId: HOME_ID,
        })
        .onConflictDoNothing({
          target: deviceCapabilityStates.capabilityId,
        });
    }

    console.info(
      `PASS: ${REQUIRED_CAPABILITIES.length} capacidades verificadas.`,
    );

    return {
      spaceId,
      deviceId,
    };
  });
}

// -----------------------------------------------------------------------------
// Aprovisionamiento principal
// -----------------------------------------------------------------------------

async function main(): Promise<void> {
  // Este script está autorizado únicamente para la base principal conocida.
  if (env.DATABASE_NAME !== "homelab") {
    throw new Error(
      "Protección activa: este script solamente acepta DATABASE_NAME=homelab.",
    );
  }

  await mkdir(CREDENTIAL_DIRECTORY, {
    recursive: true,
    mode: 0o700,
  });

  await chmod(CREDENTIAL_DIRECTORY, 0o700);

  // Impide dos ejecuciones simultáneas del aprovisionamiento.
  const lockHandle = await open(
    LOCK_FILE,
    "wx",
    0o600,
  );

  const loggerOwner = Fastify({
    logger: {
      level: "silent",
    },
  });

  let connections:
    ReturnType<typeof createMqttConnections> | undefined;

  try {
    await lockHandle.writeFile(
      `pid=${process.pid}\ncreatedAt=${new Date().toISOString()}\n`,
      "utf8",
    );

    await lockHandle.sync();

    console.info("===== APROVISIONAMIENTO CTRL-HL01 =====");
    console.info(`Base de datos: ${env.DATABASE_NAME}`);
    console.info(`Vivienda: ${HOME_NAME}`);
    console.info(`Dispositivo: ${DEVICE_KEY}`);
    console.info("");

    await pool.query("SELECT 1");

    console.info("PASS: PostgreSQL disponible.");

    connections = createMqttConnections(loggerOwner.log);

    await waitForConnection(
      connections.provisioner,
      "MQTT provisioner",
    );

    console.info("PASS: provisionador MQTT conectado.");

    const resources = await ensureDeviceResources();

    console.info(`Home ID: ${HOME_ID}`);
    console.info(`Space ID: ${resources.spaceId}`);
    console.info(`Device ID: ${resources.deviceId}`);

    const credentialRepository =
      new PostgresDeviceCredentialRepository(db);

    const identityProvisioner =
      new MosquittoDeviceIdentityProvisioner(
        connections.dynamicSecurity,
      );

    const existingCredentialFile =
      await readStoredCredential();

    const existingCredentialRows = await db
      .select({
        id: deviceCredentials.id,
        tokenHash: deviceCredentials.tokenHash,
        provisioningStatus: deviceCredentials.provisioningStatus,
      })
      .from(deviceCredentials)
      .where(
        and(
          eq(deviceCredentials.homeId, HOME_ID),
          eq(deviceCredentials.deviceId, resources.deviceId),
        ),
      );

    let storedCredential: StoredDeviceCredential;

    if (existingCredentialFile) {
      // La credencial local debe corresponder a este dispositivo y a una
      // credencial ACTIVE cuyo hash coincida con la contraseña guardada.
      const saved = existingCredentialFile;

      if (
        saved.homeId !== HOME_ID ||
        saved.deviceId !== resources.deviceId ||
        saved.deviceKey !== DEVICE_KEY ||
        saved.mqttUsername !== saved.credentialId ||
        saved.mqttClientId !== resources.deviceId
      ) {
        throw new Error(
          "El archivo privado existe, pero no corresponde a esta identidad. No se sobrescribirá.",
        );
      }

      const databaseCredential = existingCredentialRows.find(
        (row) => row.id === saved.credentialId,
      );

      if (
        !databaseCredential ||
        databaseCredential.provisioningStatus !== "ACTIVE"
      ) {
        throw new Error(
          "El archivo privado no corresponde a una credencial ACTIVE en PostgreSQL.",
        );
      }

      const expectedHash = createHash("sha256")
        .update(saved.mqttPassword, "utf8")
        .digest("hex");

      if (databaseCredential.tokenHash !== expectedHash) {
        throw new Error(
          "El hash de la credencial local no coincide con PostgreSQL.",
        );
      }

      storedCredential = saved;

      console.info(
        "PASS: se encontró una credencial existente y validada.",
      );
    } else {
      const blockingCredentials = existingCredentialRows.filter(
        (row) =>
          row.provisioningStatus === "ACTIVE" ||
          row.provisioningStatus === "PENDING" ||
          row.provisioningStatus === "REVOKING" ||
          row.provisioningStatus === "RECONCILING_PENDING" ||
          row.provisioningStatus === "RECONCILING_REVOKING",
      );

      if (blockingCredentials.length > 0) {
        throw new Error(
          "Hay una credencial activa o pendiente, pero no existe el archivo privado. No se generará otra credencial. Revisar reconciliación.",
        );
      }

      const provisioningService =
        new DeviceProvisioningService(
          credentialRepository,
          identityProvisioner,
        );

      console.info("");
      console.info("===== CREANDO CREDENCIAL MQTT =====");

      let provisioned;

      try {
        provisioned = await provisioningService.provision({
          homeId: HOME_ID,
          deviceId: resources.deviceId,
          name: CREDENTIAL_NAME,
        });
      } catch (error) {
        if (error instanceof DeviceProvisioningError) {
          console.error(
            `Credential ID para revisar: ${error.credentialId}`,
          );
        }

        throw error;
      }

      const newCredential: StoredDeviceCredential = {
        schemaVersion: 1,
        credentialId: provisioned.credentialId,
        homeId: HOME_ID,
        deviceId: resources.deviceId,
        deviceKey: DEVICE_KEY,
        mqttUsername: provisioned.mqttUsername,
        mqttPassword: provisioned.mqttPassword,
        mqttClientId: provisioned.mqttClientId,
        createdAt: new Date().toISOString(),
      };

      try {
        await writeStoredCredential(newCredential);
      } catch (storageError) {
        console.error(
          "No se pudo guardar el archivo privado. Se intentará revocar la credencial recién creada.",
        );

        const revocationService =
          new DeviceCredentialRevocationService(
            credentialRepository,
            identityProvisioner,
          );

        try {
          await revocationService.revoke(
            provisioned.credentialId,
          );

          console.error(
            "PASS: la credencial MQTT fue revocada.",
          );
        } catch (revocationError) {
          console.error(
            "ATENCIÓN: no se pudo confirmar la revocación.",
          );

          console.error(
            `Credential ID para reconciliación: ${provisioned.credentialId}`,
          );

          console.error(
            `Detalle: ${errorMessage(revocationError)}`,
          );
        }

        throw new Error(
          `Falló el almacenamiento seguro de credenciales: ${errorMessage(storageError)}`,
        );
      }

      storedCredential = newCredential;

      console.info(
        "PASS: credencial creada y almacenada fuera del repositorio.",
      );
      console.info(
        `Credential ID: ${provisioned.credentialId}`,
      );
    }

    console.info("");
    console.info("===== VERIFICANDO AUTENTICACIÓN MQTT =====");

    await verifyDeviceMqttAuthentication(storedCredential);

    console.info("");
    console.info("===== RESULTADO =====");
    console.info("PASS: vivienda validada.");
    console.info("PASS: espacio disponible.");
    console.info("PASS: dispositivo registrado como SIMULATED.");
    console.info("PASS: capacidades registradas.");
    console.info("PASS: credencial MQTT ACTIVE y validada.");
    console.info("PASS: autenticación del dispositivo confirmada.");
    console.info("");
    console.info(`Archivo privado: ${CREDENTIAL_FILE}`);
    console.info("Permisos esperados: directorio 0700 / archivo 0600");
    console.info("");
    console.info(
      "CTRL-HL01 está preparado para la siguiente etapa de integración.",
    );
  } finally {
    if (connections) {
      await connections.close().catch((error) => {
        console.error(
          "Error cerrando conexiones MQTT:",
          errorMessage(error),
        );
      });
    }

    await loggerOwner.close().catch(() => undefined);

    await pool.end().catch((error) => {
      console.error(
        "Error cerrando PostgreSQL:",
        errorMessage(error),
      );
    });

    await lockHandle.close().catch(() => undefined);

    await rm(LOCK_FILE, { force: true }).catch((error) => {
      console.error(
        "No se pudo eliminar el bloqueo:",
        errorMessage(error),
      );
    });
  }
}

main().catch((error) => {
  console.error("FAIL:", errorMessage(error));
  process.exitCode = 1;
});
