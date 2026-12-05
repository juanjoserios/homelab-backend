import Fastify from "fastify";

import type { MqttClient } from "mqtt";

import { createMqttConnections } from "../messaging/mqtt/connections.js";

async function waitForConnection(
  client: MqttClient,
  identity: string,
): Promise<void> {
  if (client.connected) {
    return;
  }

  await new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => {
      client.removeListener("connect", handleConnect);

      reject(
        new Error(`MQTT ${identity} connection timed out.`),
      );
    }, 15_000);

    const handleConnect = (): void => {
      clearTimeout(timeout);
      resolve();
    };

    client.once("connect", handleConnect);
  });
}

const loggerOwner = Fastify({
  logger: {
    level: "silent",
  },
});

const connections = createMqttConnections(loggerOwner.log);

try {
  console.info("Esperando conexiones MQTT...");

  await Promise.all([
    waitForConnection(connections.backend, "backend"),
    waitForConnection(connections.provisioner, "provisioner"),
  ]);

  console.info("Backend MQTT conectado.");
  console.info("Provisioner MQTT conectado.");

  console.info("Consultando Dynamic Security...");

  const response = await connections.dynamicSecurity.listClients();

  console.info("PASS: respuesta Dynamic Security recibida.");
  console.info(`Comando confirmado: ${response.command}`);
  console.info("La comunicación administrativa está operativa.");
} catch (error) {
  console.error("FAIL: no se pudo verificar Dynamic Security.");

  if (error instanceof Error) {
    console.error(error.message);
  }

  process.exitCode = 1;
} finally {
  await connections.close();
  await loggerOwner.close();
}
