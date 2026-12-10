import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  access,
  lstat,
  open,
} from "node:fs/promises";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";

import { connect, type MqttClient } from "mqtt";
import { z } from "zod";

import {
  deviceCommandMessageSchema,
  deviceCommandResultSchema,
} from "../messaging/mqtt/device-mqtt-schemas.js";

import {
  deviceCommandsTopic,
  deviceCommandResultsTopic,
} from "../messaging/mqtt/device-topics.js";

import {
  loadPersistedDeviceEnergy,
} from "../infrastructure/database/postgres-device-energy-state-repository.js";

import {
  loadPersistedThermostatStartupConfig,
  type ThermostatStartupConfig,
} from "../infrastructure/database/postgres-device-thermostat-startup-config-repository.js";

const EXPECTED_DEVICE_ID = "f7a797cf-41cf-4f6f-b01a-ace27aab34f6";
const ENERGY_TICK_INTERVAL_MS = 1000;
const COMMAND_RESPONSE_TIMEOUT_MS = 15_000;
const MAX_PENDING_COMMANDS = 64;
const MAX_COMMAND_PAYLOAD_BYTES = 8192;

const DEFAULT_SIMULATOR_PATH =
  "/media/juanjo/Zorin_Disco/Proyectos/CTRL-HL01/build/native_controller_jsonl";

const SIMULATOR_PATH = resolve(
  process.env.CTRL_HL01_SIMULATOR_PATH ?? DEFAULT_SIMULATOR_PATH,
);

const credentialSchema = z.object({
  schemaVersion: z.literal(1),
  credentialId: z.string().uuid(),
  homeId: z.string().uuid(),
  deviceId: z.string().uuid(),
  deviceKey: z.literal("CTRL-HL01"),
  mqttUsername: z.string().min(1),
  mqttPassword: z.string().min(1),
  mqttClientId: z.string().min(1),
  createdAt: z.string(),
}).strict();

const simulatorSnapshotSchema = z.object({
  schemaVersion: z.literal(2),
  temperatureC: z.number().finite().nullable(),
  temperatureValid: z.boolean(),
  relativeHumidityPercent: z.number().finite().nullable(),
  humidityValid: z.boolean(),
  communicationAvailable: z.boolean(),
  // Campo de compatibilidad: debe coincidir con temperatureValid.
  sensorValid: z.boolean(),
  targetTemperatureC: z.number().finite(),
  mode: z.enum(["AUTO", "MANUAL"]),
  relayOn: z.boolean(),
  actuatorFault: z.boolean(),
  fault: z.enum([
    "NONE",
    "SENSOR_INVALID",
    "CONFIG_INVALID",
  ]),
  ratedPowerWatts: z.number().finite().positive().max(20000),
  instantaneousPowerWatts: z.number().finite().min(0).max(20000),
  energyConsumedKwh: z.number().finite().min(0),
}).strict().superRefine((snapshot, context) => {
  if (snapshot.temperatureValid && snapshot.temperatureC === null) {
    context.addIssue({
      code: "custom",
      message: "Una temperatura válida debe incluir un valor numérico.",
      path: ["temperatureC"],
    });
  }

  if (!snapshot.temperatureValid && snapshot.temperatureC !== null) {
    context.addIssue({
      code: "custom",
      message: "Una temperatura inválida debe informarse como null.",
      path: ["temperatureC"],
    });
  }

  if (snapshot.humidityValid && snapshot.relativeHumidityPercent === null) {
    context.addIssue({
      code: "custom",
      message: "Una humedad válida debe incluir un valor numérico.",
      path: ["relativeHumidityPercent"],
    });
  }

  if (!snapshot.humidityValid && snapshot.relativeHumidityPercent !== null) {
    context.addIssue({
      code: "custom",
      message: "Una humedad inválida debe informarse como null.",
      path: ["relativeHumidityPercent"],
    });
  }

  if (snapshot.sensorValid !== snapshot.temperatureValid) {
    context.addIssue({
      code: "custom",
      message: "sensorValid debe coincidir con temperatureValid.",
      path: ["sensorValid"],
    });
  }

  if (
    !snapshot.communicationAvailable &&
    (snapshot.temperatureValid || snapshot.humidityValid)
  ) {
    context.addIssue({
      code: "custom",
      message: "Sin comunicación, ninguna medición ambiental puede ser válida.",
      path: ["communicationAvailable"],
    });
  }

  if (!snapshot.temperatureValid && snapshot.relayOn) {
    context.addIssue({
      code: "custom",
      message: "El relé debe permanecer apagado ante una temperatura inválida.",
      path: ["relayOn"],
    });
  }

  if (
    snapshot.fault === "SENSOR_INVALID" &&
    snapshot.temperatureValid
  ) {
    context.addIssue({
      code: "custom",
      message: "El estado de falla no coincide con la validez de temperatura.",
      path: ["fault"],
    });
  }

  const expectedPower =
    snapshot.relayOn && snapshot.fault === "NONE"
      ? snapshot.ratedPowerWatts
      : 0;

  if (
    Math.abs(
      snapshot.instantaneousPowerWatts - expectedPower,
    ) > 0.001
  ) {
    context.addIssue({
      code: "custom",
      message: "La potencia instantánea no coincide con el estado del relé.",
      path: ["instantaneousPowerWatts"],
    });
  }
});

type StoredCredential = z.infer<typeof credentialSchema>;
type SimulatorSnapshot = z.infer<typeof simulatorSnapshotSchema>;


const simulatorCommandResultSchema = z.object({
  eventType: z.literal("command-result"),
  commandId: z.string().uuid(),
  status: z.enum(["ACKNOWLEDGED", "FAILED"]),
  capabilityCode: z.string().nullable(),
  reportedValue: z.union([
    z.string(),
    z.number().finite(),
    z.boolean(),
    z.null(),
  ]),
  errorCode: z.string().nullable(),
}).strict().superRefine((result, context) => {
  if (
    result.status === "ACKNOWLEDGED" &&
    result.errorCode !== null
  ) {
    context.addIssue({
      code: "custom",
      message: "An acknowledged command cannot contain an error code.",
      path: ["errorCode"],
    });
  }

  if (
    result.status === "FAILED" &&
    result.errorCode === null
  ) {
    context.addIssue({
      code: "custom",
      message: "A failed command must contain an error code.",
      path: ["errorCode"],
    });
  }
});

type SimulatorCommandResult = z.infer<
  typeof simulatorCommandResultSchema
>;

function getCredentialPath(): string {
  return resolve(
    process.env.CTRL_HL01_CREDENTIAL_FILE ??
      join(
        homedir(),
        ".config",
        "homelab",
        "devices",
        "ctrl-hl01.json",
      ),
  );
}

function assertPrivatePermissions(
  mode: number,
  description: string,
): void {
  if ((mode & 0o077) !== 0) {
    throw new Error(
      `${description} tiene permisos demasiado abiertos. Se requiere acceso exclusivo del propietario.`,
    );
  }
}

function assertCurrentUser(
  uid: number,
  description: string,
): void {
  if (
    typeof process.getuid === "function" &&
    uid !== process.getuid()
  ) {
    throw new Error(
      `${description} no pertenece al usuario que ejecuta el puente.`,
    );
  }
}

async function loadCredential(): Promise<StoredCredential> {
  const credentialPath = getCredentialPath();
  const directoryPath = dirname(credentialPath);

  const directoryMetadata = await lstat(directoryPath);

  if (
    !directoryMetadata.isDirectory() ||
    directoryMetadata.isSymbolicLink()
  ) {
    throw new Error(
      "El directorio de credenciales no es un directorio privado válido.",
    );
  }

  assertPrivatePermissions(
    directoryMetadata.mode,
    "El directorio de credenciales",
  );

  assertCurrentUser(
    directoryMetadata.uid,
    "El directorio de credenciales",
  );

  // O_NOFOLLOW evita abrir accidentalmente un enlace simbólico.
  const handle = await open(
    credentialPath,
    constants.O_RDONLY | constants.O_NOFOLLOW,
  );

  try {
    const metadata = await handle.stat();

    if (!metadata.isFile()) {
      throw new Error(
        "La ruta de credenciales no corresponde a un archivo regular.",
      );
    }

    assertPrivatePermissions(
      metadata.mode,
      "El archivo de credenciales",
    );

    assertCurrentUser(
      metadata.uid,
      "El archivo de credenciales",
    );

    const raw = await handle.readFile("utf8");
    const parsed: unknown = JSON.parse(raw);
    const credential = credentialSchema.parse(parsed);

    if (
      credential.mqttUsername !== credential.credentialId ||
      credential.mqttClientId !== credential.deviceId
    ) {
      throw new Error(
        "La identidad MQTT guardada no coincide con el dispositivo.",
      );
    }

    return credential;
  } finally {
    await handle.close();
  }
}

function createTelemetryPayload(
  snapshot: SimulatorSnapshot,
  deviceId: string,
): {
  payload: string;
  messageId: string;
  measurementCount: number;
} {
  const measurements: Array<{
    capabilityCode: string;
    value: number | string | boolean;
  }> = [];

  // Una lectura inválida no se persiste como valor numérico.
  // Su estado se transmite mediante las capacidades de validez.
  if (snapshot.temperatureValid && snapshot.temperatureC !== null) {
    measurements.push({
      capabilityCode: "TEMPERATURE",
      value: snapshot.temperatureC,
    });
  }

  if (
    snapshot.humidityValid &&
    snapshot.relativeHumidityPercent !== null
  ) {
    measurements.push({
      capabilityCode: "HUMIDITY",
      value: snapshot.relativeHumidityPercent,
    });
  }

  measurements.push(
    {
      capabilityCode: "TEMPERATURE_VALID",
      value: snapshot.temperatureValid,
    },
    {
      capabilityCode: "HUMIDITY_VALID",
      value: snapshot.humidityValid,
    },
    {
      capabilityCode: "SENSOR_COMMUNICATION_AVAILABLE",
      value: snapshot.communicationAvailable,
    },
    {
      capabilityCode: "ACTUATOR_FAULT",
      value: snapshot.actuatorFault,
    },
    {
      capabilityCode: "TARGET_TEMPERATURE",
      value: snapshot.targetTemperatureC,
    },
    {
      capabilityCode: "THERMOSTAT_MODE",
      value: snapshot.mode,
    },
    {
      capabilityCode: "THERMOSTAT_STATE",
      value: snapshot.actuatorFault
        ? "ACTUATOR_FAULT"
        : snapshot.fault !== "NONE"
          ? snapshot.fault
          : snapshot.relayOn
            ? "ACTIVE"
            : "IDLE",
    },
    {
      capabilityCode: "RELAY_OUTPUT",
      value: snapshot.relayOn,
    },
    {
      capabilityCode: "ELECTRIC_POWER",
      value: snapshot.instantaneousPowerWatts,
    },
    {
      capabilityCode: "ELECTRIC_ENERGY",
      value: snapshot.energyConsumedKwh,
    },
  );

  const messageId = randomUUID();

  const message = {
    protocolVersion: 2,
    messageId,
    deviceId,
    measuredAt: new Date().toISOString(),
    measurements,
  };

  return {
    payload: JSON.stringify(message),
    messageId,
    measurementCount: measurements.length,
  };
}


function toSimulatorCommandLine(
  command: z.infer<typeof deviceCommandMessageSchema>,
): {
  line: string;
  capabilityCode: string | null;
} {
  let simulatorCommand = "UNSUPPORTED_COMMAND";
  let simulatorValue = "false";
  let capabilityCode: string | null = null;

  switch (command.commandType) {
    case "SET_TARGET_TEMPERATURE":
      simulatorCommand = "SET_TARGET_TEMPERATURE";
      capabilityCode = "TARGET_TEMPERATURE";
      simulatorValue =
        typeof command.value === "number"
          ? command.value.toString()
          : "__INVALID__";
      break;

    case "SET_THERMOSTAT_MODE":
      simulatorCommand = "SET_THERMOSTAT_MODE";
      capabilityCode = "THERMOSTAT_MODE";
      simulatorValue =
        command.value === "AUTO" || command.value === "MANUAL"
          ? command.value
          : "__INVALID__";
      break;

    case "SET_RELAY":
      simulatorCommand = "SET_RELAY";
      capabilityCode = "RELAY_OUTPUT";
      simulatorValue =
        typeof command.value === "boolean"
          ? String(command.value)
          : "__INVALID__";
      break;
  }

  return {
    line: `command ${command.commandId} ${simulatorCommand} ${simulatorValue}\n`,
    capabilityCode,
  };
}

async function waitForMqttConnection(
  client: MqttClient,
  timeoutMs: number,
): Promise<void> {
  if (client.connected) {
    return;
  }

  await new Promise<void>((resolveConnection, reject) => {
    const timeout = setTimeout(() => {
      client.removeListener("connect", onConnect);

      reject(
        new Error(
          "No se pudo conectar con Mosquitto dentro del tiempo permitido.",
        ),
      );
    }, timeoutMs);

    const onConnect = (): void => {
      clearTimeout(timeout);
      resolveConnection();
    };

    client.once("connect", onConnect);
  });
}

async function createMqttConnection(
  credential: StoredCredential,
): Promise<MqttClient> {
  const { env } = await import("../config/env.js");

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
    reconnectPeriod: env.MQTT_RECONNECT_PERIOD_MS,

    resubscribe: true,
    queueQoSZero: false,
  });

  client.on("connect", () => {
    console.error("[MQTT] Conexión establecida.");
  });

  client.on("reconnect", () => {
    console.error("[MQTT] Intentando reconectar...");
  });

  client.on("offline", () => {
    console.error("[MQTT] Conexión fuera de línea.");
  });

  client.on("error", (error) => {
    console.error("[MQTT] Error:", error.message);
  });

  await waitForMqttConnection(
    client,
    Math.max(env.MQTT_CONNECT_TIMEOUT_MS * 3, 30_000),
  );

  return client;
}

async function runSimulator(
  deviceId: string,
  dryRun: boolean,
  interactive: boolean,
  mqttClient: MqttClient | undefined,
  initialEnergyKwh: number,
  initialThermostatConfig: ThermostatStartupConfig,
): Promise<void> {
  await access(SIMULATOR_PATH, constants.X_OK);

  console.error(
    `[CTRL-HL01] Ejecutando ${SIMULATOR_PATH}`,
  );

  const simulator = spawn(
    SIMULATOR_PATH,
    [
      "--initial-target-temperature",
      String(initialThermostatConfig.targetTemperatureC),
      "--initial-mode",
      initialThermostatConfig.mode,
    ],
    {
      stdio: ["pipe", "pipe", "inherit"],
    },
  );

  if (!simulator.stdout || !simulator.stdin) {
    throw new Error(
      "No se pudieron abrir los canales JSONL del simulador.",
    );
  }

  const exitPromise = once(
    simulator,
    "exit",
  ) as Promise<[number | null, NodeJS.Signals | null]>;

  // La promesa se conserva para comprobar el resultado al finalizar.
  void exitPromise.catch(() => undefined);

  simulator.on("error", (error) => {
    console.error(
      "[CTRL-HL01] Error al ejecutar el simulador:",
      error.message,
    );
  });

  const reader = createInterface({
    input: simulator.stdout,
    crlfDelay: Infinity,
  });

  let eventCount = 0;
  let interrupted = false;
  let initialSnapshotReceived = false;
  let restorationConfirmed = false;

  type PendingDeviceCommand = {
    capabilityCode: string | null;
    timeout: NodeJS.Timeout;
  };

  const pendingCommands = new Map<string, PendingDeviceCommand>();
  const completedCommandIds = new Set<string>();

  const commandTopic = deviceCommandsTopic(deviceId);
  const commandResultsTopic = deviceCommandResultsTopic(deviceId);

  const rememberCompletedCommand = (commandId: string): void => {
    completedCommandIds.add(commandId);

    if (completedCommandIds.size > 1000) {
      const oldest = completedCommandIds.values().next().value;

      if (oldest !== undefined) {
        completedCommandIds.delete(oldest);
      }
    }
  };

  const publishCommandResult = async (
    commandId: string,
    status: "ACKNOWLEDGED" | "FAILED",
    capabilityCode: string | null,
    reportedValue: string | number | boolean | null,
    errorCode: string | null,
  ): Promise<void> => {
    if (!mqttClient) {
      throw new Error(
        "No existe conexión MQTT para publicar el resultado del comando.",
      );
    }

    const result = deviceCommandResultSchema.parse({
      protocolVersion: 1,
      commandId,
      deviceId,
      status,
      capabilityCode,
      reportedValue,
      errorCode,
      completedAt: new Date().toISOString(),
    });

    await mqttClient.publishAsync(
      commandResultsTopic,
      JSON.stringify(result),
      {
        qos: 1,
        retain: false,
      },
    );

    console.error(
      `[MQTT] Resultado ${status} publicado. commandId ${commandId}, topic ${commandResultsTopic}.`,
    );
  };

  const writeSimulatorCommand = async (line: string): Promise<void> => {
    if (
      simulator.exitCode !== null ||
      simulator.stdin.destroyed ||
      simulator.stdin.writableEnded
    ) {
      throw new Error("El simulador no está disponible para recibir comandos.");
    }

    const accepted = simulator.stdin.write(line);

    if (!accepted) {
      await once(simulator.stdin, "drain");
    }
  };

  const handleCommandMessage = async (
    receivedTopic: string,
    payload: Buffer,
  ): Promise<void> => {
    if (receivedTopic !== commandTopic) {
      return;
    }

    if (
      payload.byteLength === 0 ||
      payload.byteLength > MAX_COMMAND_PAYLOAD_BYTES
    ) {
      console.error("[MQTT] Comando rechazado por tamaño de payload inválido.");
      return;
    }

    let rawCommand: unknown;

    try {
      rawCommand = JSON.parse(payload.toString("utf8")) as unknown;
    } catch {
      console.error("[MQTT] Comando rechazado: JSON inválido.");
      return;
    }

    const parsedCommand = deviceCommandMessageSchema.safeParse(rawCommand);

    if (!parsedCommand.success) {
      console.error("[MQTT] Comando rechazado: contrato MQTT inválido.");
      return;
    }

    const command = parsedCommand.data;

    if (pendingCommands.has(command.commandId)) {
      console.error(
        `[MQTT] Comando duplicado en ejecución ignorado: ${command.commandId}.`,
      );
      return;
    }

    if (completedCommandIds.has(command.commandId)) {
      console.error(
        `[MQTT] Comando ya procesado ignorado: ${command.commandId}.`,
      );
      return;
    }

    const translated = toSimulatorCommandLine(command);

    if (pendingCommands.size >= MAX_PENDING_COMMANDS) {
      rememberCompletedCommand(command.commandId);

      await publishCommandResult(
        command.commandId,
        "FAILED",
        translated.capabilityCode,
        null,
        "DEVICE_BUSY",
      );
      return;
    }

    const timeout = setTimeout(() => {
      const pending = pendingCommands.get(command.commandId);

      if (!pending) {
        return;
      }

      pendingCommands.delete(command.commandId);
      rememberCompletedCommand(command.commandId);

      console.error(
        `[CTRL-HL01] Timeout esperando resultado del comando ${command.commandId}.`,
      );

      void publishCommandResult(
        command.commandId,
        "FAILED",
        pending.capabilityCode,
        null,
        "COMMAND_TIMEOUT",
      ).catch((error: unknown) => {
        console.error(
          "[MQTT] No se pudo publicar el timeout del comando:",
          error instanceof Error ? error.message : "Error desconocido",
        );
      });
    }, COMMAND_RESPONSE_TIMEOUT_MS);

    pendingCommands.set(command.commandId, {
      capabilityCode: translated.capabilityCode,
      timeout,
    });

    try {
      await writeSimulatorCommand(translated.line);

      console.error(
        `[MQTT] Comando enviado al núcleo C: ${command.commandType}, commandId ${command.commandId}.`,
      );
    } catch (error) {
      clearTimeout(timeout);
      pendingCommands.delete(command.commandId);
      rememberCompletedCommand(command.commandId);

      await publishCommandResult(
        command.commandId,
        "FAILED",
        translated.capabilityCode,
        null,
        "SIMULATOR_UNAVAILABLE",
      );

      console.error(
        "[CTRL-HL01] No se pudo transmitir el comando al simulador:",
        error instanceof Error ? error.message : "Error desconocido",
      );
    }
  };

  const handleSimulatorCommandResult = async (
    result: SimulatorCommandResult,
  ): Promise<void> => {
    const pending = pendingCommands.get(result.commandId);

    if (!pending) {
      console.error(
        `[CTRL-HL01] Resultado sin comando pendiente ignorado: ${result.commandId}.`,
      );
      return;
    }

    clearTimeout(pending.timeout);
    pendingCommands.delete(result.commandId);
    rememberCompletedCommand(result.commandId);

    if (pending.capabilityCode !== result.capabilityCode) {
      console.error(
        `[CTRL-HL01] Capacidad inesperada en resultado de comando ${result.commandId}.`,
      );

      await publishCommandResult(
        result.commandId,
        "FAILED",
        pending.capabilityCode,
        null,
        "RESULT_CAPABILITY_MISMATCH",
      );

      return;
    }

    await publishCommandResult(
      result.commandId,
      result.status,
      result.capabilityCode,
      result.reportedValue,
      result.errorCode,
    );
  };

  const onMqttMessage = (
    receivedTopic: string,
    payload: Buffer,
  ): void => {
    void handleCommandMessage(receivedTopic, payload).catch(
      (error: unknown) => {
        console.error(
          "[MQTT] Error procesando comando:",
          error instanceof Error ? error.message : "Error desconocido",
        );
      },
    );
  };

  // La consola interactiva también puede utilizarse con MQTT real,
  // exclusivamente cuando se habilita explícitamente --interactive.
  if (interactive && !dryRun) {
    console.error(
      "[CTRL-HL01] Consola interactiva local habilitada. Los comandos se enviarán al simulador conectado por MQTT.",
    );
  }

  const terminalInput = dryRun || interactive
    ? createInterface({
        input: process.stdin,
        crlfDelay: Infinity,
      })
    : undefined;

  terminalInput?.on("line", (line) => {
    if (
      !simulator.stdin.destroyed &&
      !simulator.stdin.writableEnded
    ) {
      simulator.stdin.write(`${line}\n`);
    }
  });

  terminalInput?.on("close", () => {
    if (
      !simulator.stdin.destroyed &&
      !simulator.stdin.writableEnded
    ) {
      simulator.stdin.end();
    }
  });

  simulator.stdin.on("error", (error) => {
    console.error(
      "[CTRL-HL01] Error en la entrada del simulador:",
      error.message,
    );
  });

  const stopSimulator = (): void => {
    interrupted = true;
    simulator.kill("SIGTERM");
  };

  process.once("SIGINT", stopSimulator);
  process.once("SIGTERM", stopSimulator);

  let energyTimer: NodeJS.Timeout | undefined;
  let restorationTimeout: NodeJS.Timeout | undefined;
  let lastEnergyTick: bigint | undefined;
  let energyTickInFlight = false;

  const advanceEnergyClock = async (): Promise<void> => {
    const previousTick = lastEnergyTick;

    if (
      previousTick === undefined ||
      interrupted ||
      simulator.exitCode !== null ||
      simulator.stdin.destroyed ||
      simulator.stdin.writableEnded ||
      energyTickInFlight
    ) {
      return;
    }

    energyTickInFlight = true;

    try {
      const now = process.hrtime.bigint();

      const elapsedSeconds =
        Number(now - previousTick) / 1_000_000_000;

      if (
        !Number.isFinite(elapsedSeconds) ||
        elapsedSeconds <= 0
      ) {
        throw new Error(
          "El reloj energético produjo un intervalo inválido.",
        );
      }

      const accepted = simulator.stdin.write(
        `advance ${elapsedSeconds.toFixed(6)}
`,
      );

      lastEnergyTick = now;

      if (!accepted) {
        await once(simulator.stdin, "drain");
      }
    } finally {
      energyTickInFlight = false;
    }
  };

  const startEnergyClock = (): void => {
    if (energyTimer !== undefined) {
      return;
    }

    lastEnergyTick = process.hrtime.bigint();

    energyTimer = setInterval(() => {
      void advanceEnergyClock().catch((error: unknown) => {
        console.error(
          "[CTRL-HL01] Error avanzando el reloj energético:",
          error instanceof Error ? error.message : "Error desconocido",
        );

        stopSimulator();
      });
    }, ENERGY_TICK_INTERVAL_MS);
  };


  const topic =
    `homelab/v1/devices/${deviceId}/telemetry`;

  try {
    restorationTimeout = setTimeout(() => {
      if (!restorationConfirmed && !interrupted) {
        console.error(
          "[CTRL-HL01] No se confirmó la restauración energética dentro del tiempo permitido.",
        );
        simulator.kill("SIGTERM");
      }
    }, 5000);

    const restoreAccepted = simulator.stdin.write(
      `energy set ${initialEnergyKwh.toString()}\n`,
    );

    if (!restoreAccepted) {
      await once(simulator.stdin, "drain");
    }

    for await (const line of reader) {
      if (!line.trim()) {
        continue;
      }

      eventCount += 1;

      let rawSnapshot: unknown;

      try {
        rawSnapshot = JSON.parse(line) as unknown;
      } catch {
        throw new Error(
          `El simulador emitió JSON inválido en el evento ${eventCount}.`,
        );
      }

      if (
        typeof rawSnapshot === "object" &&
        rawSnapshot !== null &&
        "eventType" in rawSnapshot
      ) {
        const commandResult = simulatorCommandResultSchema.safeParse(
          rawSnapshot,
        );

        if (!commandResult.success) {
          throw new Error(
            `Resultado de comando JSONL inválido en el evento ${eventCount}.`,
          );
        }

        await handleSimulatorCommandResult(commandResult.data);
        continue;
      }

      const parsed = simulatorSnapshotSchema.safeParse(
        rawSnapshot,
      );

      if (!parsed.success) {
        const details = parsed.error.issues
          .map((issue) =>
            `${issue.path.join(".")}: ${issue.message}`,
          )
          .join("; ");

        throw new Error(
          `Instantánea inválida en el evento ${eventCount}: ${details}`,
        );
      }

      if (!initialSnapshotReceived) {
        initialSnapshotReceived = true;

        if (parsed.data.energyConsumedKwh !== 0) {
          throw new Error(
            "El simulador no comenzó con el acumulado inicial esperado.",
          );
        }

        const targetDifference = Math.abs(
          parsed.data.targetTemperatureC -
            initialThermostatConfig.targetTemperatureC,
        );

        // El snapshot JSONL serializa el setpoint con tres decimales.
        if (targetDifference > 0.00051) {
          throw new Error(
            "El primer snapshot no coincide con TARGET_TEMPERATURE recuperado de PostgreSQL.",
          );
        }

        if (parsed.data.mode !== initialThermostatConfig.mode) {
          throw new Error(
            "El primer snapshot no coincide con THERMOSTAT_MODE recuperado de PostgreSQL.",
          );
        }

        if (
          initialThermostatConfig.mode === "MANUAL" &&
          (
            parsed.data.relayOn ||
            parsed.data.instantaneousPowerWatts !== 0
          )
        ) {
          throw new Error(
            "El simulador MANUAL no comenzó en estado seguro: el relé debe estar apagado y la potencia debe ser cero.",
          );
        }

        console.error(
          `[CTRL-HL01] Configuración inicial confirmada: target=${parsed.data.targetTemperatureC} °C, mode=${parsed.data.mode}, relay=${parsed.data.relayOn ? "ON" : "OFF"}.`,
        );

        // Snapshot de inicialización: nunca se publica.
        continue;
      }

      if (!restorationConfirmed) {
        const tolerance = Math.max(
          0.000001,
          Math.abs(initialEnergyKwh) * 0.000000001,
        );

        const difference = Math.abs(
          parsed.data.energyConsumedKwh - initialEnergyKwh,
        );

        if (difference > tolerance) {
          throw new Error(
            "El simulador no confirmó el acumulado energético restaurado.",
          );
        }

        restorationConfirmed = true;

        if (!dryRun) {
          if (!mqttClient) {
            throw new Error(
              "No existe conexión MQTT para recibir comandos.",
            );
          }

          mqttClient.on("message", onMqttMessage);

          const grants = await mqttClient.subscribeAsync(
            commandTopic,
            { qos: 1 },
          );

          if (
            grants.length !== 1 ||
            grants[0]?.qos !== 1
          ) {
            throw new Error(
              "Mosquitto no concedió la suscripción de comandos en QoS 1.",
            );
          }

          console.error(
            `[MQTT] Suscripción de comandos confirmada: ${commandTopic}.`,
          );
        }

        if (restorationTimeout !== undefined) {
          clearTimeout(restorationTimeout);
          restorationTimeout = undefined;
        }

        startEnergyClock();

        console.error(
          `[CTRL-HL01] Acumulado energético restaurado: ${initialEnergyKwh} kWh.`,
        );
      }

      const telemetry = createTelemetryPayload(
        parsed.data,
        deviceId,
      );

      if (dryRun) {
        // En modo de prueba, stdout contiene solo mensajes MQTT simulados.
        process.stdout.write(`${telemetry.payload}\n`);
      } else {
        if (!mqttClient) {
          throw new Error(
            "No existe una conexión MQTT disponible.",
          );
        }

        // QoS 1: esperamos la confirmación MQTT antes de continuar.
        await mqttClient.publishAsync(
          topic,
          telemetry.payload,
          {
            qos: 1,
            retain: false,
          },
        );

        console.error(
          `[MQTT] PUBACK confirmado. Evento ${eventCount}, mediciones ${telemetry.measurementCount}, messageId ${telemetry.messageId}`,
        );
      }
    }

    const [exitCode, signal] = await exitPromise;

    if (interrupted) {
      console.error("[CTRL-HL01] Simulador detenido.");
      return;
    }

    if (!restorationConfirmed) {
      throw new Error(
        "El simulador finalizó sin confirmar la restauración energética.",
      );
    }

    if (exitCode !== 0) {
      throw new Error(
        `El simulador finalizó con código ${exitCode} y señal ${signal}.`,
      );
    }

    if (eventCount === 0) {
      throw new Error(
        "El simulador terminó sin emitir ninguna instantánea.",
      );
    }

    console.error(
      `[CTRL-HL01] Simulador finalizado. Eventos procesados: ${eventCount}.`,
    );
  } catch (error) {
    simulator.kill("SIGTERM");
    throw error;
  } finally {
    if (energyTimer !== undefined) {
      clearInterval(energyTimer);
    }

    if (restorationTimeout !== undefined) {
      clearTimeout(restorationTimeout);
    }

    for (const pending of pendingCommands.values()) {
      clearTimeout(pending.timeout);
    }

    pendingCommands.clear();

    mqttClient?.removeListener("message", onMqttMessage);

    terminalInput?.close();
    reader.close();

    process.removeListener("SIGINT", stopSimulator);
    process.removeListener("SIGTERM", stopSimulator);
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const dryRun = args.includes("--dry-run");
  const interactive = args.includes("--interactive");
  const restoreFromDatabase = args.includes("--restore-from-db");

  if (
    args.some(
      (argument) =>
        argument !== "--dry-run" &&
        argument !== "--restore-from-db" &&
        argument !== "--interactive",
    ) ||
    args.filter((argument) => argument === "--dry-run").length > 1 ||
    args.filter((argument) => argument === "--restore-from-db").length > 1 ||
    args.filter((argument) => argument === "--interactive").length > 1 ||
    (restoreFromDatabase && !dryRun)
  ) {
    throw new Error(
      "Uso: device:run-ctrl-hl01 [--dry-run [--restore-from-db]] [--interactive]",
    );
  }

  let mqttClient: MqttClient | undefined;
  let initialEnergyKwh = 0;

  let initialThermostatConfig: ThermostatStartupConfig = {
    targetTemperatureC: 24,
    mode: "AUTO",
  };

  try {
    let deviceId = EXPECTED_DEVICE_ID;

    if (dryRun) {
      console.error(
        "[DRY-RUN] No se leerán credenciales MQTT del dispositivo ni se conectará a Mosquitto.",
      );

      if (restoreFromDatabase) {
        const database = await import("../database/client.js");

        try {
          initialEnergyKwh = await loadPersistedDeviceEnergy(
            database.db,
            deviceId,
          );

          initialThermostatConfig =
            await loadPersistedThermostatStartupConfig(
              database.db,
              deviceId,
            );
        } finally {
          await database.pool.end();
        }

        console.error(
          `[PostgreSQL/DRY-RUN] Acumulado recuperado en modo lectura: ${initialEnergyKwh} kWh.`,
        );

        console.error(
          `[PostgreSQL/DRY-RUN] Configuración recuperada: target=${initialThermostatConfig.targetTemperatureC} °C, mode=${initialThermostatConfig.mode}.`,
        );
      }
    } else {
      const credential = await loadCredential();
      deviceId = credential.deviceId;

      if (deviceId !== EXPECTED_DEVICE_ID) {
        throw new Error(
          "El archivo privado no corresponde al CTRL-HL01 registrado.",
        );
      }

      const database = await import("../database/client.js");

      try {
        initialEnergyKwh = await loadPersistedDeviceEnergy(
          database.db,
          deviceId,
        );

        initialThermostatConfig =
          await loadPersistedThermostatStartupConfig(
            database.db,
            deviceId,
          );
      } finally {
        await database.pool.end();
      }

      console.error(
        `[PostgreSQL] Acumulado ELECTRIC_ENERGY recuperado: ${initialEnergyKwh} kWh.`,
      );

      console.error(
        `[PostgreSQL] Configuración confirmada recuperada: target=${initialThermostatConfig.targetTemperatureC} °C, mode=${initialThermostatConfig.mode}.`,
      );

      mqttClient = await createMqttConnection(credential);

      console.error(
        `[MQTT] Dispositivo autenticado. Topic: homelab/v1/devices/${deviceId}/telemetry`,
      );
    }

    await runSimulator(
      deviceId,
      dryRun,
      interactive,
      mqttClient,
      initialEnergyKwh,
      initialThermostatConfig,
    );
  } finally {
    if (mqttClient) {
      await mqttClient.endAsync(false).catch((error) => {
        console.error(
          "[MQTT] Error cerrando la conexión:",
          error instanceof Error
            ? error.message
            : "Error desconocido",
        );
      });
    }
  }
}

main().catch((error: unknown) => {
  console.error(
    "[CTRL-HL01 BRIDGE] Error:",
    error instanceof Error
      ? error.message
      : "Error desconocido",
  );

  process.exitCode = 1;
});
