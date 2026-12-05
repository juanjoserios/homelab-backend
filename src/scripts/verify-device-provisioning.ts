import { randomBytes, randomUUID } from "node:crypto";

import Fastify from "fastify";
import { connect, type MqttClient } from "mqtt";

import { env } from "../config/env.js";
import { createMqttConnections } from "../messaging/mqtt/connections.js";

async function waitForConnection(
  client: MqttClient,
  identity: string,
): Promise<void> {
  if (client.connected) return;

  await new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => {
      cleanup();
      reject(new Error(`Connection timeout: ${identity}`));
    }, 15_000);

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

function waitForMessage(
  client: MqttClient,
  expectedTopic: string,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      cleanup();
      reject(new Error(`Message timeout: ${expectedTopic}`));
    }, 5_000);

    const onMessage = (topic: string, payload: Buffer): void => {
      if (topic !== expectedTopic) return;
      cleanup();
      resolve(payload);
    };

    const cleanup = (): void => {
      clearTimeout(timeout);
      client.removeListener("message", onMessage);
    };

    client.on("message", onMessage);
  });
}

function getReasonCode(packet: unknown): number | undefined {
  if (
    typeof packet === "object" &&
    packet !== null &&
    "reasonCode" in packet &&
    typeof packet.reasonCode === "number"
  ) {
    return packet.reasonCode;
  }

  return undefined;
}

async function expectDeniedPublication(
  client: MqttClient,
  topic: string,
): Promise<void> {
  try {
    const packet = await client.publishAsync(
      topic,
      JSON.stringify({ test: true }),
      { qos: 1 },
    );

    if (getReasonCode(packet) !== 135) {
      throw new Error(`Publication was not rejected: ${topic}`);
    }
  } catch (error) {
    if (
      error instanceof Error &&
      error.message.includes("Not authorized")
    ) {
      return;
    }

    throw error;
  }
}

function isDeniedSubscriptionError(error: unknown): boolean {
  if (
    !(error instanceof Error) ||
    !error.message.includes("Not authorized") ||
    !("packet" in error)
  ) {
    return false;
  }

  const packet = error.packet;

  if (
    typeof packet !== "object" ||
    packet === null ||
    !("granted" in packet)
  ) {
    return false;
  }

  return (
    Array.isArray(packet.granted) &&
    packet.granted.includes(135)
  );
}

async function expectDeniedSubscription(
  client: MqttClient,
  topic: string,
): Promise<void> {
  try {
    const grants = await client.subscribeAsync(
      topic,
      { qos: 1 },
    );

    if (
      grants.length > 0 &&
      grants.every((grant) => grant.qos === 128)
    ) {
      return;
    }
  } catch (error) {
    if (isDeniedSubscriptionError(error)) {
      return;
    }

    throw error;
  }

  throw new Error(`Subscription was not rejected: ${topic}`);
}

async function main(): Promise<void> {
  const loggerOwner = Fastify({
    logger: { level: "silent" },
  });

  const connections = createMqttConnections(loggerOwner.log);

  const deviceId = randomUUID();
  const otherDeviceId = randomUUID();
  const credentialId = randomUUID();
  const deviceToken = randomBytes(32).toString("base64url");

  let deviceClient: MqttClient | undefined;
  let provisioned = false;

  const ownTelemetryTopic =
    `homelab/v1/devices/${deviceId}/telemetry`;

  const ownCommandsTopic =
    `homelab/v1/devices/${deviceId}/commands`;

  const foreignTelemetryTopic =
    `homelab/v1/devices/${otherDeviceId}/telemetry`;

  const foreignCommandsTopic =
    `homelab/v1/devices/${otherDeviceId}/commands`;

  try {
    console.info("===== ESPERANDO SERVICIOS MQTT =====");

    await Promise.all([
      waitForConnection(connections.backend, "backend"),
      waitForConnection(connections.provisioner, "provisioner"),
    ]);

    console.info("PASS: conexiones de servicios establecidas.");

    console.info("\n===== CREANDO CLIENTE TEMPORAL =====");

    await connections.dynamicSecurity.createClient({
      username: credentialId,
      password: deviceToken,
      clientId: deviceId,
      roleName: "homelab_device_role",
      rolePriority: 10,
    });

    provisioned = true;

    console.info("PASS: cliente creado y rol asignado.");
    console.info(`Client ID de prueba: ${deviceId}`);

    deviceClient = connect({
      host: env.MQTT_HOST,
      port: env.MQTT_PORT,
      protocol: "mqtt",
      protocolVersion: 5,
      clientId: deviceId,
      username: credentialId,
      password: deviceToken,
      clean: true,
      keepalive: 30,
      connectTimeout: env.MQTT_CONNECT_TIMEOUT_MS,
      reconnectPeriod: 0,
    });

    await waitForConnection(deviceClient, "temporary-device");

    console.info("PASS: dispositivo autenticado.");

    console.info("\n===== TELEMETRIA DISPOSITIVO -> BACKEND =====");

    await connections.backend.subscribeAsync(
      ownTelemetryTopic,
      { qos: 1 },
    );

    const telemetryReceived = waitForMessage(
      connections.backend,
      ownTelemetryTopic,
    );

    await deviceClient.publishAsync(
      ownTelemetryTopic,
      JSON.stringify({
        protocolVersion: 1,
        deviceId,
        measurements: [
          {
            capabilityCode: "TEMPERATURE",
            value: 22.5,
          },
        ],
      }),
      { qos: 1 },
    );

    const telemetry = await telemetryReceived;

    console.info(
      "PASS: backend recibió telemetría:",
      telemetry.toString("utf8"),
    );

    console.info("\n===== COMANDOS BACKEND -> DISPOSITIVO =====");

    const commandSubscription = await deviceClient.subscribeAsync(
      ownCommandsTopic,
      { qos: 1 },
    );

    if (
      commandSubscription.length === 0 ||
      commandSubscription[0]?.qos === 128
    ) {
      throw new Error("Device command subscription was rejected.");
    }

    const commandReceived = waitForMessage(
      deviceClient,
      ownCommandsTopic,
    );

    await connections.backend.publishAsync(
      ownCommandsTopic,
      JSON.stringify({
        protocolVersion: 1,
        commandId: randomUUID(),
        commandType: "SET_MODE",
        value: "AUTO",
      }),
      { qos: 1 },
    );

    const command = await commandReceived;

    console.info(
      "PASS: dispositivo recibió comando:",
      command.toString("utf8"),
    );

    console.info("\n===== AISLAMIENTO DE OTRO DISPOSITIVO =====");

    await expectDeniedSubscription(
      deviceClient,
      foreignCommandsTopic,
    );

    console.info("PASS: suscripción ajena rechazada.");

    await expectDeniedPublication(
      deviceClient,
      foreignTelemetryTopic,
    );

    console.info("PASS: publicación en tópico ajeno rechazada.");

    await expectDeniedPublication(
      deviceClient,
      ownCommandsTopic,
    );

    console.info("PASS: dispositivo no puede publicar comandos.");

    console.info("\nTODAS LAS PRUEBAS SUPERADAS.");
  } finally {
    if (deviceClient) {
      await deviceClient.endAsync(false);
    }

    if (provisioned) {
      try {
        await connections.dynamicSecurity.deleteClient(credentialId);
        console.info("Cliente temporal eliminado de Mosquitto.");
      } catch (error) {
        console.error(
          "ATENCION: no se pudo eliminar el cliente temporal.",
          error instanceof Error ? error.message : error,
        );
        process.exitCode = 1;
      }
    }

    await connections.close();
    await loggerOwner.close();
  }
}

await main();
