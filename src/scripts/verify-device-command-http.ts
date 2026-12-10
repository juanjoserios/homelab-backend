import assert from "node:assert/strict";

import Fastify, {
  type FastifyRequest,
  type preHandlerHookHandler,
} from "fastify";

import {
  DeviceCommandError,
} from "../application/devices/device-command-errors.js";

import type {
  DeviceCommandType,
  DeviceCommandRecord,
} from "../application/ports/device-command-repository.js";

import {
  DeviceCommandService,
} from "../application/devices/device-command-service.js";

import {
  registerDeviceCommandHttpRoutes,
} from "../presentation/http/device-command-routes.js";

const HOME_ID = "10000000-0000-4000-8000-000000000001";
const DEVICE_ID = "20000000-0000-4000-8000-000000000002";
const USER_ID = "30000000-0000-4000-8000-000000000003";
const COMMAND_ID = "40000000-0000-4000-8000-000000000004";

const SESSION_COOKIE = "test_session=valid";
const CSRF_TOKEN = "test-csrf-token";

const now = "2026-12-09T00:00:00.000Z";

function createRecord(
  commandType: DeviceCommandType,
  value: number | string | boolean,
): DeviceCommandRecord {
  const capabilityCode =
    commandType === "SET_RELAY"
      ? "RELAY_CONTROL"
      : commandType === "SET_TARGET_TEMPERATURE"
        ? "TARGET_TEMPERATURE"
        : "THERMOSTAT_MODE";

  const reportedCapabilityCode =
    commandType === "SET_RELAY"
      ? "RELAY_OUTPUT"
      : capabilityCode;

  return {
    id: COMMAND_ID,
    homeId: HOME_ID,
    deviceId: DEVICE_ID,
    commandType,
    capabilityCode,
    reportedCapabilityCode,
    desiredValue: value,
    status: "SENT",
    createdAt: now,
    sentAt: now,
    completedAt: null,
    errorCode: null,
    errorMessage: null,
  };
}

async function main(): Promise<void> {
  const requests: Array<{
    homeId: string;
    deviceId: string;
    requestedByUserId: string;
    commandType: unknown;
    value: unknown;
    idempotencyKey?: string;
  }> = [];

  let controlAllowed = true;
  let viewAllowed = true;
  let simulatedError: DeviceCommandError | undefined;
  let requestedRecord: DeviceCommandRecord | null = null;

  const fakeService = {
    request: async (input: (typeof requests)[number]) => {
      requests.push(input);

      if (simulatedError) {
        throw simulatedError;
      }

      const commandType = input.commandType as DeviceCommandType;

      const record = createRecord(
        commandType,
        input.value as number | string | boolean,
      );

      requestedRecord = record;
      return record;
    },

    find: async (homeId: string, commandId: string) => {
      if (
        requestedRecord &&
        homeId === HOME_ID &&
        commandId === COMMAND_ID
      ) {
        return requestedRecord;
      }

      return null;
    },
  } as unknown as DeviceCommandService;

  const app = Fastify({
    logger: false,
  });

  app.decorateRequest("authSession", null);
  app.decorateRequest("homeMembership", null);

  const authenticate = (
    request: FastifyRequest,
  ): boolean => {
    if (request.headers.cookie !== SESSION_COOKIE) {
      return false;
    }

    request.authSession = {
      user: { id: USER_ID },
    } as unknown as NonNullable<typeof request.authSession>;

    return true;
  };

  const requireSession: preHandlerHookHandler = async (
    request,
    reply,
  ) => {
    if (!authenticate(request)) {
      return reply.code(401).send({
        error: "unauthenticated",
      });
    }
  };

  const requireSessionAndCsrf: preHandlerHookHandler = async (
    request,
    reply,
  ) => {
    if (!authenticate(request)) {
      return reply.code(401).send({
        error: "unauthenticated",
      });
    }

    if (request.headers["x-csrf-token"] !== CSRF_TOKEN) {
      return reply.code(403).send({
        error: "csrf_validation_failed",
      });
    }
  };

  const requireControlDevices: preHandlerHookHandler = async (
    _request,
    reply,
  ) => {
    if (!controlAllowed) {
      return reply.code(403).send({
        error: "insufficient_permissions",
      });
    }
  };

  const requireViewHome: preHandlerHookHandler = async (
    _request,
    reply,
  ) => {
    if (!viewAllowed) {
      return reply.code(403).send({
        error: "insufficient_permissions",
      });
    }
  };

  registerDeviceCommandHttpRoutes(app, {
    service: fakeService,
    requireSession,
    requireSessionAndCsrf,
    requireControlDevices,
    requireViewHome,
  });

  await app.ready();

  const baseUrl =
    `/api/homes/${HOME_ID}/devices/${DEVICE_ID}/commands`;

  const protectedHeaders = {
    cookie: SESSION_COOKIE,
    "x-csrf-token": CSRF_TOKEN,
  };

  try {
    // 1. Anonymous requests are rejected.
    const anonymous = await app.inject({
      method: "POST",
      url: baseUrl,
      payload: {
        commandType: "SET_THERMOSTAT_MODE",
        value: "AUTO",
      },
    });

    assert.equal(anonymous.statusCode, 401);
    assert.equal(requests.length, 0);

    console.info("[PASS] Anonymous command request rejected.");

    // 2. Authenticated request without CSRF is rejected.
    const missingCsrf = await app.inject({
      method: "POST",
      url: baseUrl,
      headers: {
        cookie: SESSION_COOKIE,
      },
      payload: {
        commandType: "SET_THERMOSTAT_MODE",
        value: "AUTO",
      },
    });

    assert.equal(missingCsrf.statusCode, 403);
    assert.equal(requests.length, 0);

    console.info("[PASS] Missing CSRF token rejected.");

    // 3. Users without device control permission are rejected.
    controlAllowed = false;

    const forbidden = await app.inject({
      method: "POST",
      url: baseUrl,
      headers: protectedHeaders,
      payload: {
        commandType: "SET_THERMOSTAT_MODE",
        value: "AUTO",
      },
    });

    assert.equal(forbidden.statusCode, 403);
    assert.equal(requests.length, 0);

    controlAllowed = true;

    console.info("[PASS] User without CONTROL_DEVICES permission rejected.");

    // 4. Valid temperature command.
    const temperature = await app.inject({
      method: "POST",
      url: baseUrl,
      headers: {
        ...protectedHeaders,
        "idempotency-key": "http-temperature-001",
      },
      payload: {
        commandType: "SET_TARGET_TEMPERATURE",
        value: 23.5,
      },
    });

    assert.equal(temperature.statusCode, 202);

    const temperatureBody = temperature.json<{
      command: DeviceCommandRecord;
    }>();

    assert.equal(
      temperatureBody.command.commandType,
      "SET_TARGET_TEMPERATURE",
    );

    assert.equal(temperatureBody.command.desiredValue, 23.5);
    assert.equal(requests.at(-1)?.requestedByUserId, USER_ID);
    assert.equal(requests.at(-1)?.idempotencyKey, "http-temperature-001");

    console.info("[PASS] Temperature command accepted and associated with authenticated user.");

    // 5. Mode command.
    const mode = await app.inject({
      method: "POST",
      url: baseUrl,
      headers: protectedHeaders,
      payload: {
        commandType: "SET_THERMOSTAT_MODE",
        value: "MANUAL",
      },
    });

    assert.equal(mode.statusCode, 202);
    assert.equal(
      mode.json<{ command: DeviceCommandRecord }>().command.commandType,
      "SET_THERMOSTAT_MODE",
    );

    console.info("[PASS] Thermostat mode command accepted.");

    // 6. Relay command.
    const relay = await app.inject({
      method: "POST",
      url: baseUrl,
      headers: protectedHeaders,
      payload: {
        commandType: "SET_RELAY",
        value: true,
      },
    });

    assert.equal(relay.statusCode, 202);

    const relayRecord = relay.json<{
      command: DeviceCommandRecord;
    }>().command;

    assert.equal(relayRecord.capabilityCode, "RELAY_CONTROL");
    assert.equal(relayRecord.reportedCapabilityCode, "RELAY_OUTPUT");

    console.info("[PASS] Relay command accepted with separate control/report capabilities.");

    // 7. Invalid body is rejected before reaching the service.
    const beforeInvalid = requests.length;

    const invalidBody = await app.inject({
      method: "POST",
      url: baseUrl,
      headers: protectedHeaders,
      payload: {
        commandType: "SET_TARGET_TEMPERATURE",
        value: "23.5",
      },
    });

    assert.equal(invalidBody.statusCode, 400);
    assert.equal(requests.length, beforeInvalid);

    console.info("[PASS] Invalid command body rejected.");

    // 8. Invalid idempotency header is rejected.
    const invalidIdempotency = await app.inject({
      method: "POST",
      url: baseUrl,
      headers: {
        ...protectedHeaders,
        "idempotency-key": "x".repeat(121),
      },
      payload: {
        commandType: "SET_THERMOSTAT_MODE",
        value: "AUTO",
      },
    });

    assert.equal(invalidIdempotency.statusCode, 400);
    assert.equal(requests.length, beforeInvalid);

    console.info("[PASS] Invalid idempotency header rejected.");

    // 9. Domain conflicts map to HTTP 409.
    simulatedError = new DeviceCommandError(
      "The device is offline.",
      "DEVICE_OFFLINE",
    );

    const offline = await app.inject({
      method: "POST",
      url: baseUrl,
      headers: protectedHeaders,
      payload: {
        commandType: "SET_TARGET_TEMPERATURE",
        value: 22,
      },
    });

    assert.equal(offline.statusCode, 409);
    assert.equal(
      offline.json<{ error: string }>().error,
      "device_offline",
    );

    simulatedError = undefined;

    console.info("[PASS] Domain conflicts mapped to HTTP 409.");

    // 10. Unknown home/device parameters are rejected.
    const invalidParams = await app.inject({
      method: "POST",
      url: "/api/homes/not-a-uuid/devices/not-a-uuid/commands",
      headers: protectedHeaders,
      payload: {
        commandType: "SET_THERMOSTAT_MODE",
        value: "AUTO",
      },
    });

    assert.equal(invalidParams.statusCode, 400);

    console.info("[PASS] Invalid route UUIDs rejected.");

    // 11. Reading command status requires an authenticated session.
    const statusUrl =
      `/api/homes/${HOME_ID}/commands/${COMMAND_ID}`;

    const anonymousRead = await app.inject({
      method: "GET",
      url: statusUrl,
    });

    assert.equal(anonymousRead.statusCode, 401);

    // 12. View permission is required to read command status.
    viewAllowed = false;

    const forbiddenRead = await app.inject({
      method: "GET",
      url: statusUrl,
      headers: {
        cookie: SESSION_COOKIE,
      },
    });

    assert.equal(forbiddenRead.statusCode, 403);

    viewAllowed = true;

    console.info("[PASS] Command status requires VIEW_HOME permission.");

    // 13. Existing command can be retrieved.
    const read = await app.inject({
      method: "GET",
      url: statusUrl,
      headers: {
        cookie: SESSION_COOKIE,
      },
    });

    assert.equal(read.statusCode, 200);

    const readBody = read.json<{
      command: DeviceCommandRecord;
    }>();

    assert.equal(readBody.command.id, COMMAND_ID);
    assert.equal(readBody.command.status, "SENT");

    // 14. Unknown command returns 404.
    const unknown = await app.inject({
      method: "GET",
      url: `/api/homes/${HOME_ID}/commands/50000000-0000-4000-8000-000000000005`,
      headers: {
        cookie: SESSION_COOKIE,
      },
    });

    assert.equal(unknown.statusCode, 404);

    console.info("[PASS] Command status retrieval and not-found handling.");

    // 15. GET rejects invalid IDs.
    const invalidReadParams = await app.inject({
      method: "GET",
      url: "/api/homes/not-a-uuid/commands/not-a-uuid",
      headers: {
        cookie: SESSION_COOKIE,
      },
    });

    assert.equal(invalidReadParams.statusCode, 400);

    console.info("[PASS] Invalid command status parameters rejected.");

    console.info("===== ALL DEVICE COMMAND HTTP CHECKS PASSED =====");
    console.info(`Valid command requests: ${requests.length}`);
  } finally {
    await app.close();
  }
}

main().catch((error: unknown) => {
  console.error("Device command HTTP verification failed:", error);
  process.exitCode = 1;
});
