import { readFileSync } from "node:fs";

import type { FastifyBaseLogger } from "fastify";
import { connect, type MqttClient } from "mqtt";

import { env } from "../../config/env.js";
import { DynamicSecurityClient } from "./dynamic-security-client.js";

export interface MqttConnectionStatus {
  backendConnected: boolean;
  provisionerConnected: boolean;
  allConnected: boolean;
}

function readPasswordFile(path: string, identity: string): string {
  let password: string;

  try {
    password = readFileSync(path, "utf8").trim();
  } catch {
    throw new Error(
      `Unable to read MQTT password file for ${identity}.`,
    );
  }

  if (password.length === 0) {
    throw new Error(`MQTT password file is empty for ${identity}.`);
  }

  return password;
}

interface MqttClientConnectionOptions {
  cleanSession: boolean;
  manualConnect?: boolean;
}

export interface MqttConnectionsOptions {
  manualBackendConnect?: boolean;
}

function createClient(
  identity: string,
  username: string,
  clientId: string,
  passwordFile: string,
  logger: FastifyBaseLogger,
  clientOptions: MqttClientConnectionOptions,
): MqttClient {
  const password = readPasswordFile(passwordFile, identity);

  const client = connect({
    host: env.MQTT_HOST,
    port: env.MQTT_PORT,
    protocol: "mqtt",
    protocolVersion: 4,

    username,
    password,
    clientId,

    clean: clientOptions.cleanSession,
    manualConnect: clientOptions.manualConnect ?? false,
    keepalive: 30,

    connectTimeout: env.MQTT_CONNECT_TIMEOUT_MS,
    reconnectPeriod: env.MQTT_RECONNECT_PERIOD_MS,

    resubscribe: true,
    queueQoSZero: false,
  });

  client.on("connect", () => {
    logger.info(
      { identity, clientId },
      "MQTT client connected",
    );
  });

  client.on("reconnect", () => {
    logger.warn({ identity }, "MQTT reconnecting");
  });

  client.on("offline", () => {
    logger.warn({ identity }, "MQTT client offline");
  });

  client.on("close", () => {
    logger.warn({ identity }, "MQTT connection closed");
  });

  client.on("error", (error) => {
    logger.error(
      { err: error, identity },
      "MQTT client error",
    );
  });

  return client;
}

export interface MqttConnections {
  backend: MqttClient;
  provisioner: MqttClient;
  dynamicSecurity: DynamicSecurityClient;

  getStatus(): MqttConnectionStatus;

  close(): Promise<void>;
}

export function createMqttConnections(
  logger: FastifyBaseLogger,
  options: MqttConnectionsOptions = {},
): MqttConnections {
  const backend = createClient(
    "backend",
    env.MQTT_BACKEND_USERNAME,
    env.MQTT_BACKEND_CLIENT_ID,
    env.MQTT_BACKEND_PASSWORD_FILE,
    logger,
    {
      cleanSession: false,
      manualConnect: options.manualBackendConnect ?? false,
    },
  );

  const provisioner = createClient(
    "provisioner",
    env.MQTT_PROVISIONER_USERNAME,
    env.MQTT_PROVISIONER_CLIENT_ID,
    env.MQTT_PROVISIONER_PASSWORD_FILE,
    logger,
    {
      cleanSession: true,
    },
  );

  const dynamicSecurity = new DynamicSecurityClient(provisioner);

  return {
    backend,
    provisioner,
    dynamicSecurity,

    getStatus() {
      const backendConnected = backend.connected;
      const provisionerConnected = provisioner.connected;

      return {
        backendConnected,
        provisionerConnected,
        allConnected: backendConnected && provisionerConnected,
      };
    },

    async close() {
      await dynamicSecurity.close();

      const results = await Promise.allSettled([
        backend.endAsync(false),
        provisioner.endAsync(false),
      ]);

      for (const result of results) {
        if (result.status === "rejected") {
          logger.error(
            { err: result.reason },
            "Error closing MQTT connection",
          );
        }
      }

      logger.info("MQTT connections closed");
    },
  };
}
