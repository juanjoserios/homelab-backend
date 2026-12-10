import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";

import { connect, type MqttClient } from "mqtt";

import { env } from "../config/env.js";
import { deviceCommandsTopic } from "../messaging/mqtt/device-topics.js";

const DEVICE_ID = "f7a797cf-41cf-4f6f-b01a-ace27aab34f6";

async function waitForConnection(
  client: MqttClient,
): Promise<void> {
  if (client.connected) {
    return;
  }

  await new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => {
      cleanup();
      reject(new Error("Timeout conectando el emisor de pruebas."));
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
      `[TEST INVALID COMMAND] MQTT: ${error.message}\n`,
    );
  });

  try {
    await waitForConnection(client);

    const topic = deviceCommandsTopic(DEVICE_ID);

    const cases = [
      {
        label: "JSON mal formado",
        payload: Buffer.from(
          '{"protocolVersion":1,"commandId":',
          "utf8",
        ),
      },
      {
        label: "Contrato MQTT inválido",
        payload: Buffer.from(
          JSON.stringify({
            protocolVersion: 1,
            commandId: randomUUID(),
            commandType: "SET_RELAY",
          }),
          "utf8",
        ),
      },
      {
        label: "Payload superior a 8192 bytes",
        payload: Buffer.alloc(8193, 0x41),
      },
    ];

    for (const testCase of cases) {
      await client.publishAsync(
        topic,
        testCase.payload,
        {
          qos: 1,
          retain: false,
        },
      );

      process.stdout.write(
        `[PASS] PUBACK confirmado: ${testCase.label} (${testCase.payload.byteLength} bytes).\n`,
      );
    }

    await new Promise<void>((resolve) => {
      setTimeout(resolve, 1000);
    });

    process.stdout.write(
      "[PASS] Los tres payloads inválidos fueron publicados para su verificación en el bridge.\n",
    );
  } finally {
    await client.endAsync(false);
  }
}

main().catch((error: unknown) => {
  process.stderr.write(
    `[TEST INVALID COMMAND] ${
      error instanceof Error ? error.message : "Error desconocido"
    }\n`,
  );

  process.exitCode = 1;
});
