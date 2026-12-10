import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";

import { connect, type MqttClient } from "mqtt";

import { env } from "../config/env.js";

import {
  deviceCommandMessageSchema,
  deviceCommandResultSchema,
  type DeviceCommandResultMessage,
} from "../messaging/mqtt/device-mqtt-schemas.js";

import {
  deviceCommandsTopic,
  deviceCommandResultsTopic,
} from "../messaging/mqtt/device-topics.js";

const DEVICE_ID = "f7a797cf-41cf-4f6f-b01a-ace27aab34f6";
const RESULT_TIMEOUT_MS = 25_000;

function waitForMqttConnection(
  client: MqttClient,
): Promise<void> {
  if (client.connected) {
    return Promise.resolve();
  }

  return new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => {
      cleanup();
      reject(
        new Error("Timeout esperando la conexión MQTT de pruebas."),
      );
    }, Math.max(env.MQTT_CONNECT_TIMEOUT_MS * 3, 30_000));

    const cleanup = (): void => {
      clearTimeout(timeout);
      client.removeListener("connect", onConnect);
    };

    const onConnect = (): void => {
      cleanup();
      resolve();
    };

    client.once("connect", onConnect);
  });
}

function createCommandResultWaiter(
  client: MqttClient,
  topic: string,
  commandId: string,
): {
  promise: Promise<DeviceCommandResultMessage>;
  cancel: () => void;
} {
  let cleanup = (): void => undefined;

  const promise = new Promise<DeviceCommandResultMessage>(
    (resolve, reject) => {
      const onMessage = (
        receivedTopic: string,
        payload: Buffer,
      ): void => {
        if (receivedTopic !== topic) {
          return;
        }

        let rawResult: unknown;

        try {
          rawResult = JSON.parse(payload.toString("utf8")) as unknown;
        } catch {
          process.stderr.write(
            "[TEST COMMAND] Resultado recibido con JSON inválido.\n",
          );
          return;
        }

        const parsed = deviceCommandResultSchema.safeParse(rawResult);

        if (!parsed.success) {
          process.stderr.write(
            "[TEST COMMAND] Resultado recibido con contrato inválido.\n",
          );
          return;
        }

        const result = parsed.data;

        if (
          result.commandId !== commandId ||
          result.deviceId !== DEVICE_ID
        ) {
          return;
        }

        cleanup();
        resolve(result);
      };

      const timeout = setTimeout(() => {
        cleanup();
        reject(
          new Error(
            `No se recibió el resultado del comando ${commandId} dentro del tiempo permitido.`,
          ),
        );
      }, RESULT_TIMEOUT_MS);

      cleanup = (): void => {
        clearTimeout(timeout);
        client.removeListener("message", onMessage);
      };

      client.on("message", onMessage);
    },
  );

  return {
    promise,
    cancel: () => cleanup(),
  };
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

  const commandType = process.argv[2] ?? "SET_TARGET_TEMPERATURE";
  const rawValue = process.argv[3] ?? "25";

  let commandValue: string | number | boolean;
  let expectedCapabilityCode: string | null;

  switch (commandType) {
    case "SET_TARGET_TEMPERATURE": {
      if (rawValue.trim() === "") {
        throw new Error("La temperatura objetivo no puede estar vacía.");
      }

      const parsedValue = Number(rawValue);

      if (!Number.isFinite(parsedValue)) {
        throw new Error("La temperatura objetivo debe ser un número finito.");
      }

      commandValue = parsedValue;
      expectedCapabilityCode = "TARGET_TEMPERATURE";
      break;
    }

    case "SET_THERMOSTAT_MODE":
      if (rawValue !== "AUTO" && rawValue !== "MANUAL") {
        throw new Error("El modo debe ser AUTO o MANUAL.");
      }

      commandValue = rawValue;
      expectedCapabilityCode = "THERMOSTAT_MODE";
      break;

    case "SET_RELAY":
      if (rawValue !== "true" && rawValue !== "false") {
        throw new Error("El relé debe recibir true o false.");
      }

      commandValue = rawValue === "true";
      expectedCapabilityCode = "RELAY_OUTPUT";
      break;

    case "UNSUPPORTED_TEST_COMMAND":
      commandValue = false;
      expectedCapabilityCode = null;
      break;

    default:
      throw new Error(
        "Comando no soportado por el emisor de pruebas.",
      );
  }

  if (process.argv.length > 8) {
    throw new Error(
      "Uso: run-test-device-command.ts [COMMAND_TYPE] [VALUE] [EXPECTED_STATUS] [EXPECTED_ERROR] [EXPECTED_REPORTED_VALUE] [--duplicate-after-ack]",
    );
  }

  const expectedStatus = process.argv[4] ?? "ACKNOWLEDGED";
  const expectedErrorCode = process.argv[5] === "null" ? null : process.argv[5] ?? null;

  if (
    expectedStatus !== "ACKNOWLEDGED" &&
    expectedStatus !== "FAILED"
  ) {
    throw new Error("El resultado esperado debe ser ACKNOWLEDGED o FAILED.");
  }

  if (
    (expectedStatus === "ACKNOWLEDGED" && expectedErrorCode !== null) ||
    (expectedStatus === "FAILED" && !expectedErrorCode)
  ) {
    throw new Error(
      "ACKNOWLEDGED no admite error y FAILED requiere un código de error.",
    );
  }

  const rawExpectedReportedValue = process.argv[6];

  let expectedReportedValue: string | number | boolean | null;

  if (rawExpectedReportedValue === undefined) {
    expectedReportedValue =
      expectedCapabilityCode === null
        ? null
        : expectedStatus === "FAILED" &&
            commandType === "SET_RELAY" &&
            commandValue === true
          ? false
          : commandValue;
  } else if (rawExpectedReportedValue === "null") {
    expectedReportedValue = null;
  } else if (commandType === "SET_TARGET_TEMPERATURE") {
    const parsedValue = Number(rawExpectedReportedValue);

    if (!Number.isFinite(parsedValue)) {
      throw new Error("El valor reportado esperado debe ser numérico.");
    }

    expectedReportedValue = parsedValue;
  } else if (commandType === "SET_THERMOSTAT_MODE") {
    if (
      rawExpectedReportedValue !== "AUTO" &&
      rawExpectedReportedValue !== "MANUAL"
    ) {
      throw new Error("El modo reportado esperado debe ser AUTO o MANUAL.");
    }

    expectedReportedValue = rawExpectedReportedValue;
  } else {
    if (
      rawExpectedReportedValue !== "true" &&
      rawExpectedReportedValue !== "false"
    ) {
      throw new Error("El estado reportado esperado debe ser true o false.");
    }

    expectedReportedValue = rawExpectedReportedValue === "true";
  }

  if (
    commandType === "UNSUPPORTED_TEST_COMMAND" &&
    (
      expectedStatus !== "FAILED" ||
      expectedErrorCode !== "UNSUPPORTED_COMMAND" ||
      expectedReportedValue !== null
    )
  ) {
    throw new Error(
      "UNSUPPORTED_TEST_COMMAND requiere FAILED, UNSUPPORTED_COMMAND y reportedValue null.",
    );
  }

  const duplicateAfterAck = process.argv[7] === "--duplicate-after-ack";
  const duplicateWhilePending = process.argv[7] === "--duplicate-while-pending";

  if (
    process.argv[7] !== undefined &&
    !duplicateAfterAck &&
    !duplicateWhilePending
  ) {
    throw new Error(
      "Opción adicional no reconocida para el emisor de pruebas.",
    );
  }

  const commandId = randomUUID();

  const commandsTopic = deviceCommandsTopic(DEVICE_ID);
  const resultsTopic = deviceCommandResultsTopic(DEVICE_ID);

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
      `[TEST COMMAND] Error MQTT: ${error.message}\n`,
    );
  });

  try {
    await waitForMqttConnection(client);

    process.stdout.write(
      "[TEST COMMAND] Conexión MQTT establecida.\n",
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
        "No se pudo obtener la suscripción a command-results con QoS 1.",
      );
    }

    process.stdout.write(
      `[TEST COMMAND] Suscripción QoS 1 confirmada: ${resultsTopic}\n`,
    );

    const command = deviceCommandMessageSchema.parse({
      protocolVersion: 1,
      commandId,
      commandType,
      value: commandValue,
    });

    const resultWaiter = createCommandResultWaiter(
      client,
      resultsTopic,
      commandId,
    );

    let duplicateResultCount = 0;

    const onDuplicateWhilePending = (
      receivedTopic: string,
      payload: Buffer,
    ): void => {
      if (receivedTopic !== resultsTopic) {
        return;
      }

      try {
        const rawResult = JSON.parse(payload.toString("utf8")) as unknown;
        const parsed = deviceCommandResultSchema.safeParse(rawResult);

        if (parsed.success && parsed.data.commandId === commandId) {
          duplicateResultCount += 1;
        }
      } catch {
        // Ignorar mensajes que no correspondan a un resultado válido.
      }
    };

    if (duplicateWhilePending) {
      client.on("message", onDuplicateWhilePending);
    }

    try {
      const commandPayload = JSON.stringify(command);
      const publishOptions = { qos: 1 as const, retain: false };

      if (duplicateWhilePending) {
        await Promise.all([
          client.publishAsync(commandsTopic, commandPayload, publishOptions),
          client.publishAsync(commandsTopic, commandPayload, publishOptions),
        ]);

        process.stdout.write(
          `[TEST COMMAND] Dos publicaciones simultáneas confirmadas por PUBACK. commandId: ${commandId}\n`,
        );
      } else {
        await client.publishAsync(
          commandsTopic,
          commandPayload,
          publishOptions,
        );

        process.stdout.write(
          `[TEST COMMAND] PUBACK confirmado. commandId: ${commandId}\n`,
        );
      }

      const result = await resultWaiter.promise;

      process.stdout.write(
        `===== COMMAND RESULT =====\n${JSON.stringify(result, null, 2)}\n`,
      );

      if (
        result.status !== expectedStatus ||
        result.capabilityCode !== expectedCapabilityCode ||
        result.reportedValue !== expectedReportedValue ||
        result.errorCode !== expectedErrorCode
      ) {
        throw new Error(
          "El resultado recibido no coincide con el resultado esperado de la prueba.",
        );
      }

      process.stdout.write(
        `[PASS] Resultado ${expectedStatus} validado mediante MQTT QoS 1.\n`,
      );

      if (duplicateWhilePending) {
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 1500);
        });

        if (duplicateResultCount !== 1) {
          throw new Error(
            `Se esperaba exactamente un resultado para el commandId duplicado; se recibieron ${duplicateResultCount}.`,
          );
        }

        process.stdout.write(
          "[PASS] Dos publicaciones simultáneas produjeron un único resultado.\n",
        );
      }

      if (duplicateAfterAck) {
        let duplicateResultReceived = false;

        const onDuplicateResult = (
          receivedTopic: string,
          payload: Buffer,
        ): void => {
          if (receivedTopic !== resultsTopic) {
            return;
          }

          try {
            const rawResult = JSON.parse(payload.toString("utf8")) as unknown;
            const parsed = deviceCommandResultSchema.safeParse(rawResult);

            if (
              parsed.success &&
              parsed.data.commandId === commandId
            ) {
              duplicateResultReceived = true;
            }
          } catch {
            // Los mensajes ajenos o inválidos no alteran esta comprobación.
          }
        };

        client.on("message", onDuplicateResult);

        try {
          await client.publishAsync(
            commandsTopic,
            JSON.stringify(command),
            {
              qos: 1,
              retain: false,
            },
          );

          process.stdout.write(
            "[TEST COMMAND] Segunda publicación del mismo commandId confirmada por PUBACK.\n",
          );

          await new Promise<void>((resolve) => {
            setTimeout(resolve, 1500);
          });

          if (duplicateResultReceived) {
            throw new Error(
              "El bridge publicó un segundo resultado para un commandId ya completado.",
            );
          }

          process.stdout.write(
            "[PASS] La retransmisión duplicada no generó un segundo resultado.\n",
          );
        } finally {
          client.removeListener("message", onDuplicateResult);
        }
      }
    } finally {
      resultWaiter.cancel();
      client.removeListener("message", onDuplicateWhilePending);
    }
  } finally {
    await client.endAsync(false).catch((error: unknown) => {
      process.stderr.write(
        `[TEST COMMAND] Error cerrando MQTT: ${
          error instanceof Error ? error.message : "Error desconocido"
        }\n`,
      );
    });
  }
}

main().catch((error: unknown) => {
  process.stderr.write(
    `[TEST DEVICE COMMAND] ${
      error instanceof Error ? error.message : "Error desconocido"
    }\n`,
  );

  process.exitCode = 1;
});
