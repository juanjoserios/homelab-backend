import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";

import { connect, type MqttClient } from "mqtt";

import { env } from "../config/env.js";

import {
  deviceCommandMessageSchema,
  deviceCommandResultSchema,
} from "../messaging/mqtt/device-mqtt-schemas.js";

import {
  deviceCommandsTopic,
  deviceCommandResultsTopic,
} from "../messaging/mqtt/device-topics.js";

const DEVICE_ID = "f7a797cf-41cf-4f6f-b01a-ace27aab34f6";
const BURST_SIZE = 512;
const RESULT_TIMEOUT_MS = 30_000;

async function waitForConnection(
  client: MqttClient,
): Promise<void> {
  if (client.connected) {
    return;
  }

  await new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => {
      cleanup();
      reject(new Error("Timeout conectando el emisor de saturación."));
    }, Math.max(env.MQTT_CONNECT_TIMEOUT_MS * 3, 30_000));

    const cleanup = (): void => {
      clearTimeout(timeout);
      client.removeListener("connect", onConnect);
      client.removeListener("error", onError);
    };

    const onConnect = (): void => {
      cleanup();
      resolve();
    };

    const onError = (error: Error): void => {
      cleanup();
      reject(error);
    };

    client.once("connect", onConnect);
    client.once("error", onError);
  });
}

async function main(): Promise<void> {
  if (
    env.NODE_ENV !== "test" ||
    env.DATABASE_NAME !== "homelab_test"
  ) {
    throw new Error(
      "Este emisor solo puede ejecutarse con NODE_ENV=test y DATABASE_NAME=homelab_test.",
    );
  }

  const password = readFileSync(
    env.MQTT_BACKEND_PASSWORD_FILE,
    "utf8",
  ).trim();

  if (!password) {
    throw new Error("La credencial MQTT del backend está vacía.");
  }

  const client = connect({
    host: env.MQTT_HOST,
    port: env.MQTT_PORT,
    protocol: "mqtt",
    protocolVersion: 4,

    username: env.MQTT_BACKEND_USERNAME,
    password,
    clientId: env.MQTT_BACKEND_CLIENT_ID,

    clean: true,
    keepalive: 30,
    connectTimeout: env.MQTT_CONNECT_TIMEOUT_MS,
    reconnectPeriod: 0,
    resubscribe: false,
    queueQoSZero: false,
  });

  client.on("error", (error) => {
    process.stderr.write(
      `[TEST CAPACITY] MQTT: ${error.message}\n`,
    );
  });

  const commandsTopic = deviceCommandsTopic(DEVICE_ID);
  const resultsTopic = deviceCommandResultsTopic(DEVICE_ID);

  const expectedCommandIds = new Set<string>();
  const receivedResults = new Map<string, {
    status: "ACKNOWLEDGED" | "FAILED";
    errorCode: string | null;
    capabilityCode: string | null;
    reportedValue: unknown;
  }>();

  let resultTimeout: NodeJS.Timeout | undefined;
  let resolveResults: (() => void) | undefined;
  let rejectResults: ((error: Error) => void) | undefined;

  const resultsPromise = new Promise<void>((resolve, reject) => {
    resolveResults = resolve;
    rejectResults = reject;

    resultTimeout = setTimeout(() => {
      reject(
        new Error(
          `Timeout: recibidos ${receivedResults.size} de ${BURST_SIZE} resultados.`,
        ),
      );
    }, RESULT_TIMEOUT_MS);
  });

  const onMessage = (
    receivedTopic: string,
    payload: Buffer,
  ): void => {
    if (receivedTopic !== resultsTopic) {
      return;
    }

    let rawResult: unknown;

    try {
      rawResult = JSON.parse(payload.toString("utf8")) as unknown;
    } catch {
      return;
    }

    const parsed = deviceCommandResultSchema.safeParse(rawResult);

    if (!parsed.success) {
      return;
    }

    const result = parsed.data;

    if (
      !expectedCommandIds.has(result.commandId) ||
      receivedResults.has(result.commandId)
    ) {
      return;
    }

    receivedResults.set(result.commandId, {
      status: result.status,
      errorCode: result.errorCode,
      capabilityCode: result.capabilityCode,
      reportedValue: result.reportedValue,
    });

    if (receivedResults.size === BURST_SIZE) {
      resolveResults?.();
    }
  };

  client.on("message", onMessage);

  try {
    await waitForConnection(client);

    process.stdout.write(
      "[TEST CAPACITY] Conexión MQTT establecida.\n",
    );

    const grants = await client.subscribeAsync(
      resultsTopic,
      { qos: 1 },
    );

    if (
      grants.length !== 1 ||
      grants[0]?.qos !== 1
    ) {
      throw new Error(
        "No se obtuvo la suscripción a command-results con QoS 1.",
      );
    }

    process.stdout.write(
      "[TEST CAPACITY] Suscripción QoS 1 confirmada.\n",
    );

    const commands = Array.from(
      { length: BURST_SIZE },
      () => {
        const commandId = randomUUID();
        expectedCommandIds.add(commandId);

        const command = deviceCommandMessageSchema.parse({
          protocolVersion: 1,
          commandId,
          commandType: "CAPACITY_TEST_UNSUPPORTED",
          value: false,
        });

        return JSON.stringify(command);
      },
    );

    process.stdout.write(
      `[TEST CAPACITY] Publicando ${BURST_SIZE} comandos simultáneos.\n`,
    );

    await Promise.all(
      commands.map((payload) =>
        client.publishAsync(
          commandsTopic,
          payload,
          {
            qos: 1,
            retain: false,
          },
        ),
      ),
    );

    process.stdout.write(
      `[TEST CAPACITY] PUBACK confirmado para ${BURST_SIZE} publicaciones.\n`,
    );

    await resultsPromise;

    const busyCount = [...receivedResults.values()].filter(
      (result) => result.status === "FAILED" &&
        result.errorCode === "DEVICE_BUSY",
    ).length;

    const unsupportedCount = [...receivedResults.values()].filter(
      (result) => result.status === "FAILED" &&
        result.errorCode === "UNSUPPORTED_COMMAND" &&
        result.capabilityCode === null &&
        result.reportedValue === null,
    ).length;

    const unexpectedCount =
      BURST_SIZE - busyCount - unsupportedCount;

    process.stdout.write(
      "===== CAPACITY TEST RESULTS =====\n",
    );

    process.stdout.write(
      `Comandos enviados: ${BURST_SIZE}\n` +
      `Rechazados por saturación: ${busyCount}\n` +
      `Procesados por el núcleo C: ${unsupportedCount}\n` +
      `Resultados inesperados: ${unexpectedCount}\n`,
    );

    if (
      busyCount === 0 ||
      unsupportedCount === 0 ||
      unexpectedCount !== 0
    ) {
      throw new Error(
        "La prueba no produjo la distribución esperada entre DEVICE_BUSY y UNSUPPORTED_COMMAND.",
      );
    }

    process.stdout.write(
      "[PASS] Límite de comandos pendientes y rechazo DEVICE_BUSY comprobados.\n",
    );
  } finally {
    if (resultTimeout !== undefined) {
      clearTimeout(resultTimeout);
    }

    client.removeListener("message", onMessage);

    await client.endAsync(false).catch((error: unknown) => {
      process.stderr.write(
        `[TEST CAPACITY] Error cerrando MQTT: ${
          error instanceof Error ? error.message : "Error desconocido"
        }\n`,
      );
    });
  }
}

main().catch((error: unknown) => {
  process.stderr.write(
    `[TEST COMMAND CAPACITY] ${
      error instanceof Error ? error.message : "Error desconocido"
    }\n`,
  );

  process.exitCode = 1;
});
