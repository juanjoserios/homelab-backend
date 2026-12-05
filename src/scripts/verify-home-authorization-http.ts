import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import Fastify from "fastify";
import type { FastifyInstance } from "fastify";

import { env } from "../config/env.js";
import { db, pool } from "../database/client.js";

import {
  AuthenticationService,
} from "../application/auth/authentication-service.js";

import type {
  HomeRole,
} from "../application/ports/home-membership-repository.js";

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
  HomeAuthorizationService,
} from "../application/homes/home-authorization-service.js";

import {
  registerAuthenticationGuards,
} from "../presentation/http/authentication-guard.js";

import {
  registerAuthHttpPlugins,
} from "../presentation/http/auth-routes.js";

import {
  registerHomeHttpRoutes,
} from "../presentation/http/home-routes.js";

const FRONTEND_ORIGIN = env.FRONTEND_ORIGIN;
const TEST_PASSWORD = "HomeLab-Authorization-Test-2026!";

const roles: HomeRole[] = [
  "OWNER",
  "ADMIN",
  "MEMBER",
  "VIEWER",
];

const userId = randomUUID();
const fixtureEmail =
  `authorization-${userId}@homelab.test`;

const homeIds: string[] = [];
const roleHomeIds = new Map<HomeRole, string>();

let app: FastifyInstance | undefined;

const createHome = async (
  name: string,
): Promise<string> => {
  const homeId = randomUUID();
  homeIds.push(homeId);

  await pool.query(
    `INSERT INTO homes (id, name, timezone)
     VALUES ($1, $2, $3)`,
    [
      homeId,
      name,
      "America/Argentina/Cordoba",
    ],
  );

  return homeId;
};

const createMembership = async (
  homeId: string,
  role: HomeRole,
  status: "ACTIVE" | "SUSPENDED",
): Promise<void> => {
  await pool.query(
    `INSERT INTO home_memberships
       (home_id, user_id, role, status)
     VALUES ($1, $2, $3, $4)`,
    [homeId, userId, role, status],
  );
};

const createFixtures = async (): Promise<{
  suspendedHomeId: string;
  deletedHomeId: string;
  outsiderHomeId: string;
}> => {
  const hasher = new Argon2PasswordHasher();
  const passwordHash = await hasher.hash(TEST_PASSWORD);

  await pool.query(
    `INSERT INTO users
       (id, email, password_hash, display_name)
     VALUES ($1, $2, $3, $4)`,
    [
      userId,
      fixtureEmail,
      passwordHash,
      "Authorization Test User",
    ],
  );

  for (const role of roles) {
    const homeId = await createHome(
      `Authorization ${role} ${userId.slice(0, 8)}`,
    );

    roleHomeIds.set(role, homeId);

    await createMembership(homeId, role, "ACTIVE");
  }

  const suspendedHomeId = await createHome(
    `Authorization Suspended ${userId.slice(0, 8)}`,
  );

  await createMembership(
    suspendedHomeId,
    "MEMBER",
    "SUSPENDED",
  );

  const deletedHomeId = await createHome(
    `Authorization Deleted ${userId.slice(0, 8)}`,
  );

  await createMembership(
    deletedHomeId,
    "MEMBER",
    "ACTIVE",
  );

  await pool.query(
    "UPDATE homes SET deleted_at = now() WHERE id = $1",
    [deletedHomeId],
  );

  const outsiderHomeId = await createHome(
    `Authorization Outsider ${userId.slice(0, 8)}`,
  );

  return {
    suspendedHomeId,
    deletedHomeId,
    outsiderHomeId,
  };
};

const createTestServer = async (): Promise<{
  app: FastifyInstance;
}> => {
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

  const server = Fastify({
    logger: false,
  });

  const guards = registerAuthenticationGuards(
    server,
    authentication,
    authorization,
    false,
  );

  registerAuthHttpPlugins(server, {
    authentication,
    frontendOrigin: FRONTEND_ORIGIN,
    production: false,
  });

  registerHomeHttpRoutes(server, {
    authorization,
    requireSession: guards.requireSession,
  });

  server.get(
    "/api/test/homes/:homeId/view",
    {
      preHandler: [
        guards.requireSession,
        guards.requireHomePermission("VIEW_HOME"),
      ],
    },
    async (request) => ({
      allowed: true,
      role: request.homeMembership?.role,
    }),
  );

  server.get(
    "/api/test/homes/:homeId/manage-devices",
    {
      preHandler: [
        guards.requireSession,
        guards.requireHomePermission("MANAGE_DEVICES"),
      ],
    },
    async (request) => ({
      allowed: true,
      role: request.homeMembership?.role,
    }),
  );

  server.get(
    "/api/test/homes/:homeId/manage-members",
    {
      preHandler: [
        guards.requireSession,
        guards.requireHomePermission("MANAGE_MEMBERS"),
      ],
    },
    async (request) => ({
      allowed: true,
      role: request.homeMembership?.role,
    }),
  );

  server.get(
    "/api/test/homes/:homeId/manage-home",
    {
      preHandler: [
        guards.requireSession,
        guards.requireHomePermission("MANAGE_HOME"),
      ],
    },
    async (request) => ({
      allowed: true,
      role: request.homeMembership?.role,
    }),
  );

  server.post(
    "/api/test/homes/:homeId/control",
    {
      preHandler: [
        guards.requireSessionAndCsrf,
        guards.requireHomePermission("CONTROL_DEVICES"),
      ],
    },
    async (request) => ({
      allowed: true,
      role: request.homeMembership?.role,
    }),
  );

  await server.ready();

  return {
    app: server,
  };
};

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

  assert.ok(line, `Missing cookie: ${cookieName}`);

  const pair = line.split(";")[0];
  const separator = pair?.indexOf("=") ?? -1;

  assert.ok(separator > 0, `Malformed cookie: ${cookieName}`);

  return pair!.slice(separator + 1);
};

const run = async (): Promise<void> => {
  if (env.DATABASE_NAME !== "homelab_migration_test") {
    throw new Error(
      `Unsafe database selected: ${env.DATABASE_NAME}. ` +
      "This verification only allows homelab_migration_test.",
    );
  }

  console.log("===== HOME AUTHORIZATION HTTP VERIFICATION =====");
  console.log(`Database: ${env.DATABASE_NAME}`);

  try {
    const specialHomes = await createFixtures();

    const testServer = await createTestServer();
    app = testServer.app;
    const testApp: FastifyInstance = testServer.app;

    const anonymousHomes = await testApp.inject({
      method: "GET",
      url: "/api/homes",
    });

    assert.equal(anonymousHomes.statusCode, 401);
    console.log("[PASS] Anonymous home listing rejected.");

    const login = await testApp.inject({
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

    console.log("[PASS] Test user authenticated through HTTP.");

    const homeListing = await testApp.inject({
      method: "GET",
      url: "/api/homes",
      headers: {
        cookie: cookieHeader,
      },
    });

    assert.equal(homeListing.statusCode, 200);

    const listed = homeListing.json<{
      homes: Array<{
        homeId: string;
        name: string;
        role: HomeRole;
      }>;
    }>();

    assert.equal(listed.homes.length, 4);

    const listedRoles = listed.homes
      .map((home) => home.role)
      .sort();

    assert.deepEqual(
      listedRoles,
      ["ADMIN", "MEMBER", "OWNER", "VIEWER"],
    );

    assert.ok(
      listed.homes.every(
        (home) =>
          home.homeId !== specialHomes.suspendedHomeId &&
          home.homeId !== specialHomes.deletedHomeId,
      ),
    );

    console.log("[PASS] Home listing includes the four active memberships.");
    console.log("[PASS] Suspended and deleted homes are excluded.");

    const invalidHomeId = await testApp.inject({
      method: "GET",
      url: "/api/test/homes/not-a-uuid/view",
      headers: {
        cookie: cookieHeader,
      },
    });

    assert.equal(invalidHomeId.statusCode, 400);
    console.log("[PASS] Invalid home ID rejected.");

    for (const role of roles) {
      const homeId = roleHomeIds.get(role);

      assert.ok(homeId, `Missing fixture for role ${role}`);

      const baseHeaders = {
        cookie: cookieHeader,
      };

      const view = await testApp.inject({
        method: "GET",
        url: `/api/test/homes/${homeId}/view`,
        headers: baseHeaders,
      });

      assert.equal(view.statusCode, 200);
      assert.equal(view.json().role, role);

      const manageDevices = await testApp.inject({
        method: "GET",
        url: `/api/test/homes/${homeId}/manage-devices`,
        headers: baseHeaders,
      });

      const canManageDevices =
        role === "OWNER" || role === "ADMIN";

      assert.equal(
        manageDevices.statusCode,
        canManageDevices ? 200 : 403,
        `${role} manage devices`,
      );

      const manageMembers = await testApp.inject({
        method: "GET",
        url: `/api/test/homes/${homeId}/manage-members`,
        headers: baseHeaders,
      });

      assert.equal(
        manageMembers.statusCode,
        canManageDevices ? 200 : 403,
        `${role} manage members`,
      );

      const manageHome = await testApp.inject({
        method: "GET",
        url: `/api/test/homes/${homeId}/manage-home`,
        headers: baseHeaders,
      });

      assert.equal(
        manageHome.statusCode,
        role === "OWNER" ? 200 : 403,
        `${role} manage home`,
      );

      const control = await testApp.inject({
        method: "POST",
        url: `/api/test/homes/${homeId}/control`,
        headers: {
          ...baseHeaders,
          "x-csrf-token": csrfToken,
        },
      });

      assert.equal(
        control.statusCode,
        role === "VIEWER" ? 403 : 200,
        `${role} control devices`,
      );

      console.log(`[PASS] HTTP permission enforcement for ${role}.`);
    }

    const missingCsrf = await testApp.inject({
      method: "POST",
      url: `/api/test/homes/${roleHomeIds.get("OWNER")}/control`,
      headers: {
        cookie: cookieHeader,
      },
    });

    assert.equal(missingCsrf.statusCode, 403);
    console.log("[PASS] State-changing route requires CSRF.");

    const nonMemberHomeIds = [
      specialHomes.outsiderHomeId,
      specialHomes.suspendedHomeId,
      specialHomes.deletedHomeId,
    ];

    for (const homeId of nonMemberHomeIds) {
      const response = await testApp.inject({
        method: "GET",
        url: `/api/test/homes/${homeId}/view`,
        headers: {
          cookie: cookieHeader,
        },
      });

      assert.equal(response.statusCode, 404);
    }

    console.log("[PASS] Non-member, suspended, and deleted homes return 404.");

    console.log("===== ALL HOME AUTHORIZATION HTTP CHECKS PASSED =====");
  } finally {
    if (app) {
      await app.close();
      app = undefined;
    }

    await pool.query(
      "DELETE FROM auth_sessions WHERE user_id = $1",
      [userId],
    );

    await pool.query(
      "DELETE FROM home_memberships WHERE user_id = $1",
      [userId],
    );

    if (homeIds.length > 0) {
      await pool.query(
        "DELETE FROM homes WHERE id = ANY($1::uuid[])",
        [homeIds],
      );
    }

    await pool.query(
      "DELETE FROM users WHERE id = $1",
      [userId],
    );

    console.log("[CLEANUP] Temporary users, homes, memberships, and sessions removed.");

    await pool.end();
  }
};

run().catch((error: unknown) => {
  console.error("Home authorization HTTP verification failed:", error);
  process.exitCode = 1;
});
