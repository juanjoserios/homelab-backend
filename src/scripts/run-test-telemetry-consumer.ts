import { readFileSync } from "node:fs";

import Fastify from "fastify";
import { connect } from "mqtt";

import { env } from "../config/env.js";

import {
  DeviceTelemetryIngestionService,
} from "../application/devices/device-telemetry-ingestion-service.js";

import {
  PostgresDeviceTelemetryRepository,
} from "../infrastructure/database/postgres-device-telemetry-repository.js";

import {
  DeviceTelemetryMqttConsumer,
} from "../infrastructure/messaging/device-telemetry-mqtt-consumer.js";

async function main(): Promise<void> {
  if (
    env.NODE_ENV !== "test" ||
    env.DATABASE_NAME !== "homelab_test"
  ) {
    throw new Error(
      "Este consumidor solo puede ejecutarse con NODE_ENV=test y DATABASE_NAME=homelab_test.",
    );
  }

  const password = readFileSync(
    env.MQTT_BACKEND_PASSWORD_FILE,
    "utf8",
  ).trim();

  if (!password) {
    throw new Error("La credencial MQTT del backend está vacía.");
  }

  const database = await import("../database/client.js");

  const loggerOwner = Fastify({
    logger: {
      level: "info",
    },
  });

  const client = connect({
    host: env.MQTT_HOST,
    port: env.MQTT_PORT,
    protocol: "mqtt",
    protocolVersion: 4,

    username: env.MQTT_BACKEND_USERNAME,
    password,
    clientId: env.MQTT_BACKEND_CLIENT_ID,

    clean: false,
    manualConnect: true,
    keepalive: 30,

    connectTimeout: env.MQTT_CONNECT_TIMEOUT_MS,
    reconnectPeriod: env.MQTT_RECONNECT_PERIOD_MS,

    resubscribe: true,
    queueQoSZero: false,
  });

  client.on("error", (error) => {
    loggerOwner.log.error(
      { err: error },
      "Test telemetry consumer MQTT error",
    );
  });

  const consumer = new DeviceTelemetryMqttConsumer(
    client,
    new DeviceTelemetryIngestionService(
      new PostgresDeviceTelemetryRepository(database.db),
    ),
    loggerOwner.log,
    true,
  );

  let shutdownStarted = false;

  const shutdown = async (signal: string): Promise<void> => {
    if (shutdownStarted) {
      return;
    }

    shutdownStarted = true;

    loggerOwner.log.info(
      { signal },
      "Stopping isolated test telemetry consumer",
    );

    try {
      await client.endAsync(false);
      await consumer.stop();
      await database.pool.end();
      await loggerOwner.close();
    } catch (error) {
      loggerOwner.log.error(
        { err: error },
        "Error stopping isolated test telemetry consumer",
      );

      process.exitCode = 1;
    }
  };

  process.once("SIGINT", () => {
    void shutdown("SIGINT");
  });

  process.once("SIGTERM", () => {
    void shutdown("SIGTERM");
  });

  try {
    await consumer.start();

    loggerOwner.log.info(
      {
        database: env.DATABASE_NAME,
        deviceId: "f7a797cf-41cf-4f6f-b01a-ace27aab34f6",
      },
      "Isolated test telemetry consumer subscribed successfully",
    );

    process.stdout.write(
      "TEST CONSUMER READY: homelab_test / telemetry MQTT\n",
    );
  } catch (error) {
    await client.endAsync(false).catch(() => undefined);
    await consumer.stop().catch(() => undefined);
    await database.pool.end().catch(() => undefined);
    await loggerOwner.close().catch(() => undefined);
    throw error;
  }
}

main().catch((error: unknown) => {
  process.stderr.write(
    `[TEST TELEMETRY CONSUMER] ${
      error instanceof Error ? error.message : "Unknown error"
    }\n`,
  );

  process.exitCode = 1;
});
