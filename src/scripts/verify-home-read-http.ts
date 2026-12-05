import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import Fastify from "fastify";
import type { FastifyInstance } from "fastify";

import { env } from "../config/env.js";
import { db, pool } from "../database/client.js";

import {
  AuthenticationService,
} from "../application/auth/authentication-service.js";

import {
  HomeAuthorizationService,
} from "../application/homes/home-authorization-service.js";

import {
  HomeReadService,
} from "../application/homes/home-read-service.js";

import {
  Argon2PasswordHasher,
} from "../infrastructure/crypto/argon2-password-hasher.js";

import {
  NodeOpaqueTokenService,
} from "../infrastructure/crypto/node-opaque-token-service.js";

import {
  PostgresAuthUserRepository,
} from "../infrastructure/database/postgres-auth-user-repository.js";

import {
  PostgresAuthSessionRepository,
} from "../infrastructure/database/postgres-auth-session-repository.js";

import {
  PostgresHomeMembershipRepository,
} from "../infrastructure/database/postgres-home-membership-repository.js";

import {
  PostgresHomeReadRepository,
} from "../infrastructure/database/postgres-home-read-repository.js";

import {
  registerAuthenticationGuards,
} from "../presentation/http/authentication-guard.js";

import {
  registerAuthHttpPlugins,
} from "../presentation/http/auth-routes.js";

import {
  registerHomeHttpRoutes,
} from "../presentation/http/home-routes.js";

import {
  registerHomeReadRoutes,
} from "../presentation/http/home-read-routes.js";

const FRONTEND_ORIGIN = env.FRONTEND_ORIGIN;
const TEST_PASSWORD = "HomeLab-Read-Verification-2026!";

const userId = randomUUID();
const fixtureEmail = `home-read-${userId}@homelab.test`;

const homeId = randomUUID();
const outsiderHomeId = randomUUID();
const suspendedHomeId = randomUUID();
const deletedHomeId = randomUUID();

const activeSpaceId = randomUUID();
const deletedSpaceId = randomUUID();

const onlineDeviceId = randomUUID();
const offlineDeviceId = randomUUID();
const deletedSpaceDeviceId = randomUUID();
const deletedDeviceId = randomUUID();

const temperatureCapabilityId = randomUUID();
const humidityCapabilityId = randomUUID();
const disabledCapabilityId = randomUUID();
const motionCapabilityId = randomUUID();
const diagnosticsCapabilityId = randomUUID();
const thermostatCapabilityId = randomUUID();

const FIXTURE_TIME = new Date("2026-12-05T16:00:00.000Z");

const createdHomeIds: string[] = [];
let userCreated = false;
let app: FastifyInstance | undefined;

const extractCookie = (
  headers: string | string[] | undefined,
  cookieName: string,
): string => {
  const values = Array.isArray(headers)
    ? headers
    : headers
      ? [headers]
      : [];

  const line = values.find((value) =>
    value.startsWith(`${cookieName}=`),
  );

  assert.ok(line, `No se encontró la cookie ${cookieName}`);

  const pair = line.split(";")[0];
  const separator = pair?.indexOf("=") ?? -1;

  assert.ok(separator > 0, `Cookie inválida: ${cookieName}`);

  return pair!.slice(separator + 1);
};

const createHome = async (
  id: string,
  name: string,
): Promise<void> => {
  await pool.query(
    `INSERT INTO homes (id, name, timezone)
     VALUES ($1, $2, $3)`,
    [
      id,
      name,
      "America/Argentina/Cordoba",
    ],
  );

  createdHomeIds.push(id);
};

const createMembership = async (
  targetHomeId: string,
  status: "ACTIVE" | "SUSPENDED",
): Promise<void> => {
  await pool.query(
    `INSERT INTO home_memberships
       (home_id, user_id, role, status)
     VALUES ($1, $2, 'VIEWER', $3)`,
    [targetHomeId, userId, status],
  );
};

const createDevice = async (input: {
  id: string;
  deviceKey: string;
  name: string;
  currentSpaceId: string | null;
  status: "ONLINE" | "OFFLINE" | "UNAVAILABLE";
  deletedAt?: Date;
}): Promise<void> => {
  await pool.query(
    `INSERT INTO devices (
       id,
       home_id,
       current_space_id,
       device_key,
       name,
       manufacturer,
       model,
       firmware_version,
       protocol_version,
       status,
       last_seen_at,
       deleted_at
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
    [
      input.id,
      homeId,
      input.currentSpaceId,
      input.deviceKey,
      input.name,
      "HomeLab Test",
      "Read Verification",
      "1.0.0",
      "1",
      input.status,
      input.status === "ONLINE" ? FIXTURE_TIME : null,
      input.deletedAt ?? null,
    ],
  );
};

const createCapability = async (input: {
  id: string;
  deviceId: string;
  code: string;
  instanceKey?: string;
  enabled?: boolean;
  deletedAt?: Date;
}): Promise<void> => {
  await pool.query(
    `INSERT INTO device_capabilities (
       id,
       home_id,
       device_id,
       capability_type_code,
       instance_key,
       enabled,
       deleted_at
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      input.id,
      homeId,
      input.deviceId,
      input.code,
      input.instanceKey ?? "default",
      input.enabled ?? true,
      input.deletedAt ?? null,
    ],
  );
};

const createMeasurement = async (input: {
  capabilityId: string;
  spaceId: string | null;
  numeric?: number;
  boolean?: boolean;
  text?: string;
  json?: Record<string, unknown>;
  measuredAt: Date;
  source: "PHYSICAL" | "SIMULATED";
  quality: "VALID" | "SUSPECT" | "INVALID";
}): Promise<void> => {
  await pool.query(
    `INSERT INTO measurements (
       home_id,
       capability_id,
       space_id_at_measurement,
       value_numeric,
       value_boolean,
       value_text,
       value_json,
       measured_at,
       received_at,
       source,
       quality
     )
     VALUES (
       $1, $2, $3, $4, $5, $6, $7::jsonb,
       $8, $9, $10, $11
     )`,
    [
      homeId,
      input.capabilityId,
      input.spaceId,
      input.numeric ?? null,
      input.boolean ?? null,
      input.text ?? null,
      input.json === undefined
        ? null
        : JSON.stringify(input.json),
      input.measuredAt,
      new Date(input.measuredAt.getTime() + 1500),
      input.source,
      input.quality,
    ],
  );
};

const createFixtures = async (): Promise<void> => {
  const passwordHash = await new Argon2PasswordHasher().hash(
    TEST_PASSWORD,
  );

  await pool.query(
    `INSERT INTO users
       (id, email, password_hash, display_name)
     VALUES ($1, $2, $3, $4)`,
    [
      userId,
      fixtureEmail,
      passwordHash,
      "Home Read Verification",
    ],
  );

  userCreated = true;

  await createHome(homeId, `Read Test ${homeId.slice(0, 8)}`);
  await createHome(outsiderHomeId, `Outsider ${outsiderHomeId.slice(0, 8)}`);
  await createHome(suspendedHomeId, `Suspended ${suspendedHomeId.slice(0, 8)}`);
  await createHome(deletedHomeId, `Deleted ${deletedHomeId.slice(0, 8)}`);

  await createMembership(homeId, "ACTIVE");
  await createMembership(suspendedHomeId, "SUSPENDED");
  await createMembership(deletedHomeId, "ACTIVE");

  await pool.query(
    "UPDATE homes SET deleted_at = now() WHERE id = $1",
    [deletedHomeId],
  );

  await pool.query(
    `INSERT INTO spaces
       (id, home_id, name, description)
     VALUES ($1, $2, $3, $4)`,
    [
      activeSpaceId,
      homeId,
      "Living de prueba",
      "Ambiente activo de verificación",
    ],
  );

  await pool.query(
    `INSERT INTO spaces
       (id, home_id, name, description, deleted_at)
     VALUES ($1, $2, $3, $4, now())`,
    [
      deletedSpaceId,
      homeId,
      "Ambiente eliminado",
      "No debe aparecer en el listado activo",
    ],
  );

  await createDevice({
    id: onlineDeviceId,
    deviceKey: `READ-ONLINE-${onlineDeviceId}`,
    name: "Sensor principal",
    currentSpaceId: activeSpaceId,
    status: "ONLINE",
  });

  await createDevice({
    id: offlineDeviceId,
    deviceKey: `READ-OFFLINE-${offlineDeviceId}`,
    name: "Sensor sin ubicación",
    currentSpaceId: null,
    status: "OFFLINE",
  });

  await createDevice({
    id: deletedSpaceDeviceId,
    deviceKey: `READ-DELETED-SPACE-${deletedSpaceDeviceId}`,
    name: "Sensor en ambiente eliminado",
    currentSpaceId: deletedSpaceId,
    status: "UNAVAILABLE",
  });

  await createDevice({
    id: deletedDeviceId,
    deviceKey: `READ-DELETED-${deletedDeviceId}`,
    name: "Dispositivo eliminado",
    currentSpaceId: null,
    status: "OFFLINE",
    deletedAt: FIXTURE_TIME,
  });

  await createCapability({
    id: temperatureCapabilityId,
    deviceId: onlineDeviceId,
    code: "TEMPERATURE",
  });

  await createCapability({
    id: humidityCapabilityId,
    deviceId: onlineDeviceId,
    code: "HUMIDITY",
  });

  await createCapability({
    id: disabledCapabilityId,
    deviceId: onlineDeviceId,
    code: "CO2_CONCENTRATION",
    enabled: false,
  });

  await createCapability({
    id: motionCapabilityId,
    deviceId: offlineDeviceId,
    code: "MOTION_DETECTED",
  });

  await createCapability({
    id: diagnosticsCapabilityId,
    deviceId: offlineDeviceId,
    code: "DEVICE_DIAGNOSTICS",
  });

  await createCapability({
    id: thermostatCapabilityId,
    deviceId: deletedSpaceDeviceId,
    code: "THERMOSTAT_MODE",
  });

  await pool.query(
    `INSERT INTO device_capability_states (
       capability_id,
       home_id,
       desired_value,
       reported_value,
       reported_at,
       updated_at
     )
     VALUES ($1, $2, $3::jsonb, $4::jsonb, $5, $6)`,
    [
      temperatureCapabilityId,
      homeId,
      JSON.stringify(24),
      JSON.stringify(21.75),
      FIXTURE_TIME,
      FIXTURE_TIME,
    ],
  );

  await createMeasurement({
    capabilityId: temperatureCapabilityId,
    spaceId: activeSpaceId,
    numeric: 21.75,
    measuredAt: FIXTURE_TIME,
    source: "PHYSICAL",
    quality: "VALID",
  });

  await createMeasurement({
    capabilityId: humidityCapabilityId,
    spaceId: activeSpaceId,
    numeric: 48.5,
    measuredAt: new Date("2026-12-05T15:00:00.000Z"),
    source: "PHYSICAL",
    quality: "SUSPECT",
  });

  await createMeasurement({
    capabilityId: motionCapabilityId,
    spaceId: null,
    boolean: true,
    measuredAt: new Date("2026-12-05T14:00:00.000Z"),
    source: "PHYSICAL",
    quality: "VALID",
  });

  await createMeasurement({
    capabilityId: diagnosticsCapabilityId,
    spaceId: null,
    json: {
      signalStrength: -54,
      firmware: "1.0.0",
    },
    measuredAt: new Date("2026-12-05T13:00:00.000Z"),
    source: "PHYSICAL",
    quality: "VALID",
  });

  await createMeasurement({
    capabilityId: thermostatCapabilityId,
    spaceId: deletedSpaceId,
    text: "AUTO",
    measuredAt: new Date("2026-12-05T12:00:00.000Z"),
    source: "SIMULATED",
    quality: "INVALID",
  });
};

const cleanup = async (): Promise<void> => {
  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    if (userCreated) {
      await client.query(
        "DELETE FROM auth_sessions WHERE user_id = $1",
        [userId],
      );

      await client.query(
        "DELETE FROM home_memberships WHERE user_id = $1",
        [userId],
      );
    }

    if (createdHomeIds.length > 0) {
      const ids = createdHomeIds;

      await client.query(
        "DELETE FROM device_telemetry_messages WHERE home_id = ANY($1::uuid[])",
        [ids],
      );

      await client.query(
        "DELETE FROM measurements WHERE home_id = ANY($1::uuid[])",
        [ids],
      );

      await client.query(
        "DELETE FROM device_capability_states WHERE home_id = ANY($1::uuid[])",
        [ids],
      );

      await client.query(
        "DELETE FROM command_events WHERE home_id = ANY($1::uuid[])",
        [ids],
      );

      await client.query(
        "DELETE FROM commands WHERE home_id = ANY($1::uuid[])",
        [ids],
      );

      await client.query(
        "DELETE FROM device_credentials WHERE home_id = ANY($1::uuid[])",
        [ids],
      );

      await client.query(
        "DELETE FROM device_capabilities WHERE home_id = ANY($1::uuid[])",
        [ids],
      );

      await client.query(
        "DELETE FROM devices WHERE home_id = ANY($1::uuid[])",
        [ids],
      );

      await client.query(
        "DELETE FROM spaces WHERE home_id = ANY($1::uuid[])",
        [ids],
      );

      await client.query(
        "DELETE FROM home_memberships WHERE home_id = ANY($1::uuid[])",
        [ids],
      );

      await client.query(
        "DELETE FROM homes WHERE id = ANY($1::uuid[])",
        [ids],
      );
    }

    if (userCreated) {
      await client.query(
        "DELETE FROM users WHERE id = $1",
        [userId],
      );
    }

    await client.query("COMMIT");

    console.log("[CLEANUP] Fixtures temporales eliminados.");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
};

const run = async (): Promise<void> => {
  if (env.DATABASE_NAME !== "homelab_migration_test") {
    throw new Error(
      `Base de datos no autorizada: ${env.DATABASE_NAME}. ` +
      "Esta verificación solo permite homelab_migration_test.",
    );
  }

  console.log("===== HOME READ HTTP VERIFICATION =====");
  console.log(`Base de datos: ${env.DATABASE_NAME}`);

  try {
    await createFixtures();

    console.log("[PASS] Usuario, hogares, espacios y dispositivos creados.");
    console.log("[PASS] Capacidades con distintos tipos de datos creadas.");
    console.log("[PASS] Mediciones físicas y simuladas creadas.");

    const authentication = new AuthenticationService(
      new PostgresAuthUserRepository(db),
      new PostgresAuthSessionRepository(db),
      new Argon2PasswordHasher(),
      new NodeOpaqueTokenService(),
    );

    await authentication.prepare();

    const authorization = new HomeAuthorizationService(
      new PostgresHomeMembershipRepository(db),
    );

    const homeReadService = new HomeReadService(
      new PostgresHomeReadRepository(db),
    );

    app = Fastify({
      logger: false,
    });

    const guards = registerAuthenticationGuards(
      app,
      authentication,
      authorization,
      false,
    );

    registerAuthHttpPlugins(app, {
      authentication,
      frontendOrigin: FRONTEND_ORIGIN,
      production: false,
    });

    registerHomeHttpRoutes(app, {
      authorization,
      requireSession: guards.requireSession,
    });

    registerHomeReadRoutes(app, {
      service: homeReadService,
      requireSession: guards.requireSession,
      requireViewHome:
        guards.requireHomePermission("VIEW_HOME"),
    });

    await app.ready();

    const anonymousPaths = [
      `/api/homes/${homeId}/spaces`,
      `/api/homes/${homeId}/devices`,
      `/api/homes/${homeId}/measurements`,
    ];

    for (const url of anonymousPaths) {
      const response: { statusCode: number } = await app.inject({
        method: "GET",
        url,
      });

      assert.equal(response.statusCode, 401);
    }

    console.log("[PASS] Las tres consultas rechazan solicitudes anónimas.");

    const login = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      headers: {
        origin: FRONTEND_ORIGIN,
      },
      payload: {
        email: fixtureEmail,
        password: TEST_PASSWORD,
      },
    });

    assert.equal(login.statusCode, 200);

    const sessionToken = extractCookie(
      login.headers["set-cookie"],
      "homelab_session",
    );

    const csrfToken = extractCookie(
      login.headers["set-cookie"],
      "homelab_csrf",
    );

    const cookieHeader =
      `homelab_session=${sessionToken}; ` +
      `homelab_csrf=${csrfToken}`;

    console.log("[PASS] Usuario VIEWER autenticado por HTTP.");

    const homeListing = await app.inject({
      method: "GET",
      url: "/api/homes",
      headers: {
        cookie: cookieHeader,
      },
    });

    assert.equal(homeListing.statusCode, 200);

    const listedHomes = homeListing.json<{
      homes: Array<{ homeId: string; role: string }>;
    }>();

    assert.equal(listedHomes.homes.length, 1);
    assert.equal(listedHomes.homes[0]?.homeId, homeId);
    assert.equal(listedHomes.homes[0]?.role, "VIEWER");

    console.log("[PASS] El usuario solo recibe su hogar activo.");

    const spacesResponse = await app.inject({
      method: "GET",
      url: `/api/homes/${homeId}/spaces`,
      headers: {
        cookie: cookieHeader,
      },
    });

    assert.equal(spacesResponse.statusCode, 200);
    assert.match(
      String(spacesResponse.headers["cache-control"]),
      /no-store/,
    );

    const spacesPayload = spacesResponse.json<{
      spaces: Array<{
        id: string;
        homeId: string;
        name: string;
        description: string | null;
      }>;
    }>();

    assert.equal(spacesPayload.spaces.length, 1);
    assert.equal(spacesPayload.spaces[0]?.id, activeSpaceId);
    assert.equal(spacesPayload.spaces[0]?.homeId, homeId);
    assert.equal(
      spacesPayload.spaces[0]?.name,
      "Living de prueba",
    );

    console.log("[PASS] Los espacios activos se consultan y los eliminados se excluyen.");

    const devicesResponse = await app.inject({
      method: "GET",
      url: `/api/homes/${homeId}/devices`,
      headers: {
        cookie: cookieHeader,
      },
    });

    assert.equal(devicesResponse.statusCode, 200);

    const devicesPayload = devicesResponse.json<{
      devices: Array<{
        id: string;
        homeId: string;
        spaceId: string | null;
        spaceName: string | null;
        status: string;
        capabilities: Array<{
          id: string;
          code: string;
          dataType: string;
          isControllable: boolean;
          state: {
            desiredValue: unknown;
            reportedValue: unknown;
          } | null;
        }>;
      }>;
    }>();

    assert.equal(devicesPayload.devices.length, 3);

    const onlineDevice = devicesPayload.devices.find(
      (device) => device.id === onlineDeviceId,
    );

    const offlineDevice = devicesPayload.devices.find(
      (device) => device.id === offlineDeviceId,
    );

    const deletedSpaceDevice = devicesPayload.devices.find(
      (device) => device.id === deletedSpaceDeviceId,
    );

    assert.ok(onlineDevice);
    assert.ok(offlineDevice);
    assert.ok(deletedSpaceDevice);

    assert.equal(onlineDevice.homeId, homeId);
    assert.equal(onlineDevice.spaceId, activeSpaceId);
    assert.equal(onlineDevice.spaceName, "Living de prueba");
    assert.equal(onlineDevice.status, "ONLINE");

    assert.equal(offlineDevice.spaceId, null);
    assert.equal(offlineDevice.spaceName, null);
    assert.equal(offlineDevice.status, "OFFLINE");

    assert.equal(deletedSpaceDevice.spaceId, null);
    assert.equal(deletedSpaceDevice.spaceName, null);
    assert.equal(deletedSpaceDevice.status, "UNAVAILABLE");

    assert.ok(
      !devicesPayload.devices.some(
        (device) => device.id === deletedDeviceId,
      ),
    );

    console.log("[PASS] Dispositivos activos, estados y ubicaciones consultados.");
    console.log("[PASS] Dispositivos eliminados y espacios eliminados excluidos de la vista.");

    assert.equal(onlineDevice.capabilities.length, 2);

    const temperatureCapability = onlineDevice.capabilities.find(
      (capability) => capability.code === "TEMPERATURE",
    );

    const humidityCapability = onlineDevice.capabilities.find(
      (capability) => capability.code === "HUMIDITY",
    );

    assert.ok(temperatureCapability);
    assert.ok(humidityCapability);

    assert.equal(temperatureCapability.dataType, "NUMBER");
    assert.equal(temperatureCapability.isControllable, false);
    assert.deepEqual(
      temperatureCapability.state,
      {
        desiredValue: 24,
        reportedValue: 21.75,
        reportedAt: FIXTURE_TIME.toISOString(),
        updatedAt: FIXTURE_TIME.toISOString(),
      },
    );

    assert.equal(humidityCapability.state, null);

    assert.ok(
      !onlineDevice.capabilities.some(
        (capability) =>
          capability.id === disabledCapabilityId,
      ),
    );

    const motionCapability = offlineDevice.capabilities.find(
      (capability) => capability.id === motionCapabilityId,
    );

    const diagnosticsCapability = offlineDevice.capabilities.find(
      (capability) => capability.id === diagnosticsCapabilityId,
    );

    assert.equal(motionCapability?.dataType, "BOOLEAN");
    assert.equal(diagnosticsCapability?.dataType, "JSON");

    const thermostatCapability = deletedSpaceDevice.capabilities.find(
      (capability) => capability.id === thermostatCapabilityId,
    );

    assert.equal(thermostatCapability?.dataType, "STRING");

    console.log("[PASS] Capacidades reales, configuración y estados consultados.");
    console.log("[PASS] Capacidades deshabilitadas excluidas.");

    const measurementsResponse = await app.inject({
      method: "GET",
      url: `/api/homes/${homeId}/measurements`,
      headers: {
        cookie: cookieHeader,
      },
    });

    assert.equal(measurementsResponse.statusCode, 200);

    const measurementsPayload = measurementsResponse.json<{
      measurements: Array<{
        id: string;
        homeId: string;
        deviceId: string;
        deviceName: string;
        capabilityId: string;
        capabilityCode: string;
        spaceIdAtMeasurement: string | null;
        value: unknown;
        unit: string | null;
        source: string;
        quality: string;
        measuredAt: string;
        receivedAt: string;
      }>;
      pagination: {
        limit: number;
        returned: number;
      };
    }>();

    assert.equal(measurementsPayload.measurements.length, 5);
    assert.equal(measurementsPayload.pagination.limit, 100);
    assert.equal(measurementsPayload.pagination.returned, 5);

    const [latestMeasurement] = measurementsPayload.measurements;

    assert.equal(latestMeasurement?.capabilityCode, "TEMPERATURE");
    assert.equal(latestMeasurement?.value, 21.75);
    assert.equal(latestMeasurement?.unit, "°C");
    assert.equal(latestMeasurement?.source, "PHYSICAL");
    assert.equal(latestMeasurement?.quality, "VALID");
    assert.equal(latestMeasurement?.spaceIdAtMeasurement, activeSpaceId);

    const humidityMeasurement = measurementsPayload.measurements.find(
      (measurement) =>
        measurement.capabilityId === humidityCapabilityId,
    );

    const motionMeasurement = measurementsPayload.measurements.find(
      (measurement) =>
        measurement.capabilityId === motionCapabilityId,
    );

    const diagnosticsMeasurement = measurementsPayload.measurements.find(
      (measurement) =>
        measurement.capabilityId === diagnosticsCapabilityId,
    );

    const thermostatMeasurement = measurementsPayload.measurements.find(
      (measurement) =>
        measurement.capabilityId === thermostatCapabilityId,
    );

    assert.equal(humidityMeasurement?.value, 48.5);
    assert.equal(humidityMeasurement?.quality, "SUSPECT");

    assert.equal(motionMeasurement?.value, true);
    assert.equal(motionMeasurement?.spaceIdAtMeasurement, null);

    assert.deepEqual(
      diagnosticsMeasurement?.value,
      {
        signalStrength: -54,
        firmware: "1.0.0",
      },
    );

    assert.equal(thermostatMeasurement?.value, "AUTO");
    assert.equal(thermostatMeasurement?.quality, "INVALID");
    assert.equal(thermostatMeasurement?.source, "SIMULATED");
    assert.equal(
      thermostatMeasurement?.spaceIdAtMeasurement,
      deletedSpaceId,
    );

    assert.ok(
      new Date(latestMeasurement!.measuredAt).getTime() >
      new Date(latestMeasurement!.receivedAt).getTime() - 2000,
    );

    console.log("[PASS] Mediciones numéricas, booleanas, texto y JSON consultadas.");
    console.log("[PASS] Origen, calidad y espacio histórico preservados.");

    const limitedResponse = await app.inject({
      method: "GET",
      url: `/api/homes/${homeId}/measurements?limit=1`,
      headers: {
        cookie: cookieHeader,
      },
    });

    assert.equal(limitedResponse.statusCode, 200);

    const limitedPayload = limitedResponse.json<{
      measurements: Array<{ capabilityCode: string }>;
      pagination: { limit: number; returned: number };
    }>();

    assert.equal(limitedPayload.measurements.length, 1);
    assert.equal(limitedPayload.measurements[0]?.capabilityCode, "TEMPERATURE");
    assert.equal(limitedPayload.pagination.limit, 1);
    assert.equal(limitedPayload.pagination.returned, 1);

    console.log("[PASS] Límite máximo de resultados aplicado.");

    const range = new URLSearchParams({
      from: "2026-12-05T14:30:00.000Z",
      to: "2026-12-05T16:00:00.000Z",
      limit: "10",
    });

    const rangeResponse = await app.inject({
      method: "GET",
      url: `/api/homes/${homeId}/measurements?${range.toString()}`,
      headers: {
        cookie: cookieHeader,
      },
    });

    assert.equal(rangeResponse.statusCode, 200);

    const rangePayload = rangeResponse.json<{
      measurements: Array<{ capabilityCode: string }>;
    }>();

    assert.equal(rangePayload.measurements.length, 2);
    assert.deepEqual(
      rangePayload.measurements.map((item) => item.capabilityCode),
      ["TEMPERATURE", "HUMIDITY"],
    );

    console.log("[PASS] Filtros temporales from/to aplicados.");

    const invalidLimit = await app.inject({
      method: "GET",
      url: `/api/homes/${homeId}/measurements?limit=501`,
      headers: {
        cookie: cookieHeader,
      },
    });

    assert.equal(invalidLimit.statusCode, 400);

    const invalidDate = await app.inject({
      method: "GET",
      url: `/api/homes/${homeId}/measurements?from=fecha-invalida`,
      headers: {
        cookie: cookieHeader,
      },
    });

    assert.equal(invalidDate.statusCode, 400);

    const reversedRange = new URLSearchParams({
      from: "2026-12-05T16:00:00.000Z",
      to: "2026-12-05T12:00:00.000Z",
    });

    const reversedResponse = await app.inject({
      method: "GET",
      url: `/api/homes/${homeId}/measurements?${reversedRange.toString()}`,
      headers: {
        cookie: cookieHeader,
      },
    });

    assert.equal(reversedResponse.statusCode, 400);

    console.log("[PASS] Parámetros inválidos y rangos invertidos rechazados.");

    const invalidHomeId = await app.inject({
      method: "GET",
      url: "/api/homes/not-a-uuid/spaces",
      headers: {
        cookie: cookieHeader,
      },
    });

    assert.equal(invalidHomeId.statusCode, 400);

    console.log("[PASS] Identificadores de hogar inválidos rechazados.");

    const inaccessibleHomeIds = [
      outsiderHomeId,
      suspendedHomeId,
      deletedHomeId,
    ];

    for (const inaccessibleHomeId of inaccessibleHomeIds) {
      const response: { statusCode: number } = await app.inject({
        method: "GET",
        url: `/api/homes/${inaccessibleHomeId}/devices`,
        headers: {
          cookie: cookieHeader,
        },
      });

      assert.equal(response.statusCode, 404);
    }

    console.log("[PASS] Hogares ajenos, suspendidos y eliminados devuelven 404.");

    console.log("===== TODAS LAS VERIFICACIONES DE CONSULTA APROBADAS =====");
  } finally {
    try {
      if (app) {
        await app.close();
        app = undefined;
      }
    } finally {
      try {
        await cleanup();
      } finally {
        await pool.end();
      }
    }
  }
};

run().catch((error: unknown) => {
  console.error("Falló la verificación HTTP de consulta:", error);
  process.exitCode = 1;
});
