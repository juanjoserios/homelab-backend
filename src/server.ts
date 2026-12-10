import Fastify from "fastify";

import { env } from "./config/env.js";

import {
  AuthenticationService,
} from "./application/auth/authentication-service.js";

import {
  PostgresAuthSessionRepository,
} from "./infrastructure/database/postgres-auth-session-repository.js";

import {
  PostgresAuthUserRepository,
} from "./infrastructure/database/postgres-auth-user-repository.js";

import {
  Argon2PasswordHasher,
} from "./infrastructure/crypto/argon2-password-hasher.js";

import {
  NodeOpaqueTokenService,
} from "./infrastructure/crypto/node-opaque-token-service.js";

import {
  registerAuthHttpPlugins,
} from "./presentation/http/auth-routes.js";

import {
  PostgresHomeMembershipRepository,
} from "./infrastructure/database/postgres-home-membership-repository.js";

import {
  HomeAuthorizationService,
} from "./application/homes/home-authorization-service.js";

import {
  registerAuthenticationGuards,
} from "./presentation/http/authentication-guard.js";

import {
  registerHomeHttpRoutes,
} from "./presentation/http/home-routes.js";

import {
  HomeReadService,
} from "./application/homes/home-read-service.js";

import {
  PostgresHomeReadRepository,
} from "./infrastructure/database/postgres-home-read-repository.js";

import {
  registerHomeReadRoutes,
} from "./presentation/http/home-read-routes.js";

import {
  registerDeviceCommandHttpRoutes,
} from "./presentation/http/device-command-routes.js";
import { db, pool } from "./database/client.js";

import {
  DeviceTelemetryIngestionService,
} from "./application/devices/device-telemetry-ingestion-service.js";

import {
  DeviceCommandService,
} from "./application/devices/device-command-service.js";

import {
  PostgresDeviceTelemetryRepository,
} from "./infrastructure/database/postgres-device-telemetry-repository.js";

import {
  DeviceTelemetryMqttConsumer,
} from "./infrastructure/messaging/device-telemetry-mqtt-consumer.js";

import {
  PostgresDeviceCommandRepository,
} from "./infrastructure/database/postgres-device-command-repository.js";

import {
  DeviceCommandMqttPublisher,
} from "./infrastructure/messaging/device-command-mqtt-publisher.js";

import {
  DeviceCommandResultMqttConsumer,
} from "./infrastructure/messaging/device-command-result-mqtt-consumer.js";

import {
  DeviceMqttMessageDispatcher,
} from "./infrastructure/messaging/device-mqtt-message-dispatcher.js";

import { createMqttConnections } from "./messaging/mqtt/connections.js";

import {
  PostgresDeviceCredentialRepository,
} from "./infrastructure/database/postgres-device-credential-repository.js";

import {
  MosquittoDeviceIdentityProvisioner,
} from "./infrastructure/messaging/mosquitto-device-identity-provisioner.js";

import {
  DeviceCredentialReconciliationService,
} from "./application/devices/device-credential-reconciliation-service.js";

import {
  DeviceCredentialReconciliationRunner,
} from "./infrastructure/scheduling/device-credential-reconciliation-runner.js";

const app = Fastify({
  logger: {
    level: env.NODE_ENV === "production" ? "info" : "debug",
  },
});

const mqttConnections = createMqttConnections(app.log, {
  manualBackendConnect: true,
});

const mqttMessageDispatcher = new DeviceMqttMessageDispatcher(
  mqttConnections.backend,
);

const telemetryIngestionService = new DeviceTelemetryIngestionService(
  new PostgresDeviceTelemetryRepository(db),
);

const telemetryConsumer = new DeviceTelemetryMqttConsumer(
  mqttConnections.backend,
  telemetryIngestionService,
  app.log,
  true,
  mqttMessageDispatcher,
);

const deviceCommandService = new DeviceCommandService(
  new PostgresDeviceCommandRepository(db),
  new DeviceCommandMqttPublisher(mqttConnections.backend),
);

const commandResultConsumer = new DeviceCommandResultMqttConsumer(
  mqttConnections.backend,
  deviceCommandService,
  app.log,
  false,
  mqttMessageDispatcher,
);

const authenticationService = new AuthenticationService(
  new PostgresAuthUserRepository(db),
  new PostgresAuthSessionRepository(db),
  new Argon2PasswordHasher(),
  new NodeOpaqueTokenService(),
);

const homeAuthorizationService = new HomeAuthorizationService(
  new PostgresHomeMembershipRepository(db),
);

const authenticationGuards = registerAuthenticationGuards(
  app,
  authenticationService,
  homeAuthorizationService,
  env.NODE_ENV === "production",
);

registerAuthHttpPlugins(app, {
  authentication: authenticationService,
  frontendOrigin: env.FRONTEND_ORIGIN,
  production: env.NODE_ENV === "production",
});

registerHomeHttpRoutes(app, {
  authorization: homeAuthorizationService,
  requireSession: authenticationGuards.requireSession,
});


const homeReadService = new HomeReadService(
  new PostgresHomeReadRepository(db),
);

registerHomeReadRoutes(app, {
  service: homeReadService,
  requireSession: authenticationGuards.requireSession,
  requireViewHome:
    authenticationGuards.requireHomePermission("VIEW_HOME"),
});

registerDeviceCommandHttpRoutes(app, {
  service: deviceCommandService,
  requireSession: authenticationGuards.requireSession,
  requireSessionAndCsrf: authenticationGuards.requireSessionAndCsrf,
  requireControlDevices:
    authenticationGuards.requireHomePermission("CONTROL_DEVICES"),
  requireViewHome:
    authenticationGuards.requireHomePermission("VIEW_HOME"),
});

const credentialRepository =
  new PostgresDeviceCredentialRepository(db);

const identityProvisioner =
  new MosquittoDeviceIdentityProvisioner(
    mqttConnections.dynamicSecurity,
  );

const reconciliationService =
  new DeviceCredentialReconciliationService(
    credentialRepository,
    identityProvisioner,
    {
      staleAfterMs: env.RECONCILIATION_STALE_AFTER_MS,
      batchSize: env.RECONCILIATION_BATCH_SIZE,
    },
  );

const reconciliationRunner =
  new DeviceCredentialReconciliationRunner(
    reconciliationService,
    app.log,
    {
      intervalMs: env.RECONCILIATION_INTERVAL_MS,
    },
  );

app.get("/health/live", async () => {
  return {
    status: "ok",
    service: "homelab-backend",
  };
});

app.get("/health/ready", async (_request, reply) => {
  let databaseConnected = false;

  try {
    await pool.query("SELECT 1");
    databaseConnected = true;
  } catch (error) {
    app.log.error(error, "Database readiness check failed");
  }

  const mqttStatus = mqttConnections.getStatus();

  const telemetrySubscribed = telemetryConsumer.isSubscribed();
  const commandResultsSubscribed = commandResultConsumer.isSubscribed();

  const ready =
    databaseConnected &&
    mqttStatus.backendConnected &&
    mqttStatus.provisionerConnected &&
    telemetrySubscribed &&
    commandResultsSubscribed;

  return reply.code(ready ? 200 : 503).send({
    status: ready ? "ok" : "error",
    service: "homelab-backend",

    database: databaseConnected ? "connected" : "unavailable",

    messaging: {
      backend: mqttStatus.backendConnected ? "connected" : "unavailable",
      provisioner: mqttStatus.provisionerConnected
        ? "connected"
        : "unavailable",
    },

    deviceTelemetry: telemetrySubscribed
      ? "subscribed"
      : "unavailable",

    deviceCommandResults: commandResultsSubscribed
      ? "subscribed"
      : "unavailable",
  });
});

app.addHook("onClose", async () => {
  await reconciliationRunner.stop();
  await mqttConnections.close();
  await telemetryConsumer.stop();
  await commandResultConsumer.stop();
  await pool.end();
});

const shutdown = async (signal: string): Promise<void> => {
  app.log.info(`Received ${signal}. Shutting down...`);

  try {
    await app.close();
    process.exit(0);
  } catch (error) {
    app.log.error(error, "Error during graceful shutdown");
    process.exit(1);
  }
};

process.once("SIGINT", () => {
  void shutdown("SIGINT");
});

process.once("SIGTERM", () => {
  void shutdown("SIGTERM");
});

try {
  await authenticationService.prepare();

  app.log.info("Authentication service prepared");

  await app.listen({
    host: env.HOST,
    port: env.PORT,
  });

  await telemetryConsumer.start();

  app.log.info("Device telemetry consumer started");

  await commandResultConsumer.start();

  app.log.info("Device command result consumer started");

  if (env.RECONCILIATION_ENABLED) {
    reconciliationRunner.start();
  } else {
    app.log.warn("Device credential reconciliation is disabled");
  }
} catch (error) {
  app.log.error(error, "Failed to start HomeLab backend");
  await app.close();
  process.exit(1);
}
