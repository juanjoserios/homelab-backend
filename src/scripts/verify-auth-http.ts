import assert from "node:assert/strict";

import Fastify from "fastify";
import type { FastifyInstance } from "fastify";

import {
  AuthenticationService,
} from "../application/auth/authentication-service.js";

import type {
  ActiveAuthSession,
  AuthSessionRepository,
  CreateAuthSessionInput,
} from "../application/ports/auth-session-repository.js";

import type {
  AuthUserRecord,
  AuthUserRepository,
} from "../application/ports/auth-user-repository.js";

import {
  Argon2PasswordHasher,
} from "../infrastructure/crypto/argon2-password-hasher.js";

import {
  NodeOpaqueTokenService,
} from "../infrastructure/crypto/node-opaque-token-service.js";

import {
  registerAuthHttpPlugins,
} from "../presentation/http/auth-routes.js";

const FRONTEND_ORIGIN = "http://localhost:5173";
const SESSION_COOKIE = "homelab_session";
const CSRF_COOKIE = "homelab_csrf";
const PRODUCTION_SESSION_COOKIE = "__Host-homelab_session";
const PRODUCTION_CSRF_COOKIE = "__Host-homelab_csrf";
const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;

const TEST_PASSWORD = "HomeLab-HTTP-Test-2026!";

const user: AuthUserRecord = {
  id: "00000000-0000-4000-8000-000000000001",
  email: "owner@homelab.test",
  passwordHash: "",
  displayName: "HomeLab Owner",
};

class MemoryUserRepository implements AuthUserRepository {
  constructor(private readonly record: AuthUserRecord) {}

  async findActiveByEmail(
    email: string,
  ): Promise<AuthUserRecord | null> {
    return email === this.record.email.toLowerCase()
      ? this.record
      : null;
  }
}

interface StoredSession extends CreateAuthSessionInput {
  id: string;
  lastUsedAt: Date;
  revokedAt: Date | null;
}

class MemorySessionRepository implements AuthSessionRepository {
  readonly records: StoredSession[] = [];

  constructor(private readonly record: AuthUserRecord) {}

  async create(input: CreateAuthSessionInput): Promise<void> {
    this.records.push({
      ...input,
      id: `session-${this.records.length + 1}`,
      lastUsedAt: new Date(),
      revokedAt: null,
    });
  }

  async findActiveByTokenHash(
    tokenHash: string,
    now: Date,
  ): Promise<ActiveAuthSession | null> {
    const session = this.records.find(
      (item) =>
        item.tokenHash === tokenHash &&
        item.revokedAt === null &&
        item.expiresAt.getTime() > now.getTime(),
    );

    if (!session) {
      return null;
    }

    return {
      sessionId: session.id,
      userId: this.record.id,
      email: this.record.email,
      displayName: this.record.displayName,
      csrfTokenHash: session.csrfTokenHash,
      expiresAt: session.expiresAt,
      lastUsedAt: session.lastUsedAt,
    };
  }

  async touchLastUsed(
    sessionId: string,
    now: Date,
  ): Promise<boolean> {
    const session = this.records.find(
      (item) =>
        item.id === sessionId &&
        item.revokedAt === null &&
        item.expiresAt.getTime() > now.getTime(),
    );

    if (!session) {
      return false;
    }

    session.lastUsedAt = now;
    return true;
  }

  async revokeByTokenHash(
    tokenHash: string,
    revokedAt: Date,
  ): Promise<boolean> {
    const session = this.records.find(
      (item) =>
        item.tokenHash === tokenHash &&
        item.revokedAt === null,
    );

    if (!session) {
      return false;
    }

    session.revokedAt = revokedAt;
    return true;
  }
}

interface TestContext {
  app: FastifyInstance;
  sessions: MemorySessionRepository;
}

const createTestContext = async (production = false): Promise<TestContext> => {
  const sessions = new MemorySessionRepository(user);

  const authentication = new AuthenticationService(
    new MemoryUserRepository(user),
    sessions,
    new Argon2PasswordHasher(),
    new NodeOpaqueTokenService(),
  );

  await authentication.prepare();

  const app = Fastify({
    logger: false,
  });

  registerAuthHttpPlugins(app, {
    authentication,
    frontendOrigin: FRONTEND_ORIGIN,
    production,
  });

  await app.ready();

  return {
    app,
    sessions,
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

  const cookieHeader = values.find((value) =>
    value.startsWith(`${cookieName}=`),
  );

  assert.ok(cookieHeader, `Cookie ${cookieName} was not returned.`);

  const cookiePair = cookieHeader.split(";")[0];
  const separator = cookiePair?.indexOf("=") ?? -1;

  assert.ok(separator > 0, `Cookie ${cookieName} is malformed.`);

  return cookiePair!.slice(separator + 1);
};

const assertCookieConfiguration = (
  header: string,
  expected: {
    production: boolean;
    httpOnly: boolean;
    expiresAt: string;
  },
): void => {
  assert.match(header, /SameSite=Lax/i);
  assert.match(header, /Path=\//i);
  assert.match(
    header,
    new RegExp(`Max-Age=${SESSION_TTL_SECONDS}(?:;|$)`, "i"),
  );
  assert.doesNotMatch(header, /Domain=/i);

  const expiresAttribute = header.match(/(?:^|;\s*)Expires=([^;]+)/i);
  const expiresValue = expiresAttribute?.[1];

  assert.ok(expiresValue, "Cookie Expires attribute is missing.");

  const cookieExpiresAt = Date.parse(expiresValue);
  const responseExpiresAt = Date.parse(expected.expiresAt);

  assert.ok(Number.isFinite(cookieExpiresAt));
  assert.ok(Number.isFinite(responseExpiresAt));
  assert.ok(
    Math.abs(cookieExpiresAt - responseExpiresAt) <= 1000,
    "Cookie expiration must match the session expiration.",
  );

  if (expected.production) {
    assert.match(header, /;\s*Secure(?:;|$)/i);
  } else {
    assert.doesNotMatch(header, /;\s*Secure(?:;|$)/i);
  }

  if (expected.httpOnly) {
    assert.match(header, /;\s*HttpOnly(?:;|$)/i);
  } else {
    assert.doesNotMatch(header, /;\s*HttpOnly(?:;|$)/i);
  }
};

const runHttpFlowChecks = async (): Promise<void> => {
  const { app, sessions } = await createTestContext();

  try {
    console.log("===== AUTH HTTP FLOW =====");

    const blockedOrigin = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      headers: {
        origin: "https://malicious.example",
      },
      payload: {
        email: user.email,
        password: TEST_PASSWORD,
      },
    });

    assert.equal(blockedOrigin.statusCode, 403);
    console.log("[PASS] Untrusted origin rejected.");

    const invalidBody = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      headers: {
        origin: FRONTEND_ORIGIN,
      },
      payload: {
        email: "not-an-email",
        password: TEST_PASSWORD,
      },
    });

    assert.equal(invalidBody.statusCode, 400);
    console.log("[PASS] Invalid login payload rejected.");

    const unauthenticated = await app.inject({
      method: "GET",
      url: "/api/auth/session",
    });

    assert.equal(unauthenticated.statusCode, 401);
    console.log("[PASS] Session endpoint rejects anonymous requests.");

    const preflight = await app.inject({
      method: "OPTIONS",
      url: "/api/auth/login",
      headers: {
        origin: FRONTEND_ORIGIN,
        "access-control-request-method": "POST",
        "access-control-request-headers": "content-type",
      },
    });

    assert.equal(preflight.statusCode, 204);
    assert.equal(
      preflight.headers["access-control-allow-origin"],
      FRONTEND_ORIGIN,
    );
    assert.equal(
      preflight.headers["access-control-allow-credentials"],
      "true",
    );
    console.log("[PASS] CORS preflight allows the configured frontend.");

    const login = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      headers: {
        origin: FRONTEND_ORIGIN,
      },
      payload: {
        email: user.email,
        password: TEST_PASSWORD,
      },
    });

    assert.equal(login.statusCode, 200);
    assert.equal(
      login.headers["cache-control"],
      "no-store",
    );
    assert.equal(
      login.headers["access-control-allow-origin"],
      FRONTEND_ORIGIN,
    );

    const responseBody = login.json<{
      user: AuthUserRecord;
      expiresAt: string;
      sessionToken?: string;
      csrfToken?: string;
    }>();

    assert.equal(responseBody.user.id, user.id);
    assert.equal(responseBody.user.email, user.email);
    assert.equal(responseBody.sessionToken, undefined);
    assert.equal(responseBody.csrfToken, undefined);

    const sessionToken = extractCookie(
      login.headers["set-cookie"],
      SESSION_COOKIE,
    );

    const csrfToken = extractCookie(
      login.headers["set-cookie"],
      CSRF_COOKIE,
    );

    assert.notEqual(sessionToken, csrfToken);

    const setCookies = Array.isArray(login.headers["set-cookie"])
      ? login.headers["set-cookie"]
      : [login.headers["set-cookie"] ?? ""];

    const sessionCookieHeader = setCookies.find((item) =>
      item.startsWith(`${SESSION_COOKIE}=`),
    );

    const csrfCookieHeader = setCookies.find((item) =>
      item.startsWith(`${CSRF_COOKIE}=`),
    );

    assert.ok(sessionCookieHeader);
    assert.ok(csrfCookieHeader);
    assert.match(sessionCookieHeader, /HttpOnly/i);
    assert.doesNotMatch(csrfCookieHeader, /HttpOnly/i);
    assert.match(sessionCookieHeader, /SameSite=Lax/i);
    assert.match(csrfCookieHeader, /SameSite=Lax/i);
    assert.match(sessionCookieHeader, /Path=\//i);

    assertCookieConfiguration(sessionCookieHeader, {
      production: false,
      httpOnly: true,
      expiresAt: responseBody.expiresAt,
    });

    assertCookieConfiguration(csrfCookieHeader, {
      production: false,
      httpOnly: false,
      expiresAt: responseBody.expiresAt,
    });

    console.log("[PASS] Development cookies have the expected security attributes.");
    console.log("[PASS] Cookie Max-Age and Expires match the session expiration.");
    console.log("[PASS] Login sets separate session and CSRF cookies.");
    console.log("[PASS] Session cookie is HttpOnly; CSRF cookie is readable.");

    const cookieHeader =
      `${SESSION_COOKIE}=${sessionToken}; ` +
      `${CSRF_COOKIE}=${csrfToken}`;

    const currentSession = await app.inject({
      method: "GET",
      url: "/api/auth/session",
      headers: {
        cookie: cookieHeader,
      },
    });

    assert.equal(currentSession.statusCode, 200);
    assert.equal(currentSession.json().user.id, user.id);
    console.log("[PASS] Authenticated session endpoint returns the user.");

    const logoutWithoutCsrf = await app.inject({
      method: "POST",
      url: "/api/auth/logout",
      headers: {
        origin: FRONTEND_ORIGIN,
        cookie: cookieHeader,
      },
    });

    assert.equal(logoutWithoutCsrf.statusCode, 403);
    console.log("[PASS] Logout without CSRF header rejected.");

    const logoutWithWrongCsrf = await app.inject({
      method: "POST",
      url: "/api/auth/logout",
      headers: {
        origin: FRONTEND_ORIGIN,
        cookie: cookieHeader,
        "x-csrf-token": "invalid-csrf-token",
      },
    });

    assert.equal(logoutWithWrongCsrf.statusCode, 403);
    console.log("[PASS] Logout with invalid CSRF header rejected.");

    const logoutWithoutOrigin = await app.inject({
      method: "POST",
      url: "/api/auth/logout",
      headers: {
        cookie: cookieHeader,
        "x-csrf-token": csrfToken,
      },
    });

    assert.equal(logoutWithoutOrigin.statusCode, 403);
    console.log("[PASS] Logout without trusted Origin rejected.");

    const logout = await app.inject({
      method: "POST",
      url: "/api/auth/logout",
      headers: {
        origin: FRONTEND_ORIGIN,
        cookie: cookieHeader,
        "x-csrf-token": csrfToken,
      },
    });

    assert.equal(logout.statusCode, 204);

    const clearedCookies = Array.isArray(logout.headers["set-cookie"])
      ? logout.headers["set-cookie"]
      : [logout.headers["set-cookie"] ?? ""];

    assert.ok(
      clearedCookies.some((item) =>
        item.startsWith(`${SESSION_COOKIE}=`),
      ),
    );

    assert.ok(
      clearedCookies.some((item) =>
        item.startsWith(`${CSRF_COOKIE}=`),
      ),
    );

    console.log("[PASS] Logout revokes session and clears cookies.");

    const sessionAfterLogout = await app.inject({
      method: "GET",
      url: "/api/auth/session",
      headers: {
        cookie: cookieHeader,
      },
    });

    assert.equal(sessionAfterLogout.statusCode, 401);
    assert.equal(sessions.records.length, 1);
    assert.ok(sessions.records[0]?.revokedAt);
    console.log("[PASS] Revoked session cannot be reused.");
  } finally {
    await app.close();
  }
};

const runProductionCookieChecks = async (): Promise<void> => {
  const { app } = await createTestContext(true);

  try {
    console.log("===== AUTH PRODUCTION COOKIE SECURITY =====");

    const login = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      headers: {
        origin: FRONTEND_ORIGIN,
      },
      payload: {
        email: user.email,
        password: TEST_PASSWORD,
      },
    });

    assert.equal(login.statusCode, 200);

    const responseBody = login.json<{
      expiresAt: string;
    }>();

    const setCookies = Array.isArray(login.headers["set-cookie"])
      ? login.headers["set-cookie"]
      : [login.headers["set-cookie"] ?? ""];

    const sessionCookieHeader = setCookies.find((item) =>
      item.startsWith(`${PRODUCTION_SESSION_COOKIE}=`),
    );

    const csrfCookieHeader = setCookies.find((item) =>
      item.startsWith(`${PRODUCTION_CSRF_COOKIE}=`),
    );

    assert.ok(sessionCookieHeader);
    assert.ok(csrfCookieHeader);

    assertCookieConfiguration(sessionCookieHeader, {
      production: true,
      httpOnly: true,
      expiresAt: responseBody.expiresAt,
    });

    assertCookieConfiguration(csrfCookieHeader, {
      production: true,
      httpOnly: false,
      expiresAt: responseBody.expiresAt,
    });

    const sessionToken = extractCookie(
      login.headers["set-cookie"],
      PRODUCTION_SESSION_COOKIE,
    );

    const csrfToken = extractCookie(
      login.headers["set-cookie"],
      PRODUCTION_CSRF_COOKIE,
    );

    const cookieHeader =
      `${PRODUCTION_SESSION_COOKIE}=${sessionToken}; ` +
      `${PRODUCTION_CSRF_COOKIE}=${csrfToken}`;

    const authenticatedSession = await app.inject({
      method: "GET",
      url: "/api/auth/session",
      headers: {
        cookie: cookieHeader,
      },
    });

    assert.equal(authenticatedSession.statusCode, 200);

    const logout = await app.inject({
      method: "POST",
      url: "/api/auth/logout",
      headers: {
        origin: FRONTEND_ORIGIN,
        cookie: cookieHeader,
        "x-csrf-token": csrfToken,
      },
    });

    assert.equal(logout.statusCode, 204);

    const clearedCookies = Array.isArray(logout.headers["set-cookie"])
      ? logout.headers["set-cookie"]
      : [logout.headers["set-cookie"] ?? ""];

    const clearedSessionCookie = clearedCookies.find((item) =>
      item.startsWith(`${PRODUCTION_SESSION_COOKIE}=`),
    );

    const clearedCsrfCookie = clearedCookies.find((item) =>
      item.startsWith(`${PRODUCTION_CSRF_COOKIE}=`),
    );

    assert.ok(clearedSessionCookie);
    assert.ok(clearedCsrfCookie);

    for (const header of [clearedSessionCookie, clearedCsrfCookie]) {
      assert.match(header, /;\s*Secure(?:;|$)/i);
      assert.match(header, /Path=\//i);
      assert.match(header, /SameSite=Lax/i);
      assert.doesNotMatch(header, /Domain=/i);
    }

    console.log("[PASS] Production uses the __Host- cookie names.");
    console.log("[PASS] Production cookies include Secure and Path=/ without Domain.");
    console.log("[PASS] Production session and CSRF cookie attributes are correct.");
    console.log("[PASS] Logout clears both production cookies securely.");
  } finally {
    await app.close();
  }
};

const runRateLimitChecks = async (): Promise<void> => {
  const { app } = await createTestContext();

  try {
    console.log("===== AUTH RATE LIMIT =====");

    for (let attempt = 1; attempt <= 6; attempt += 1) {
      const response = await app.inject({
        method: "POST",
        url: "/api/auth/login",
        headers: {
          origin: FRONTEND_ORIGIN,
        },
        payload: {
          email: user.email,
          password: "Wrong-Password-For-Rate-Limit!",
        },
      });

      if (attempt <= 5) {
        assert.equal(
          response.statusCode,
          401,
          `Attempt ${attempt} should return 401.`,
        );
      } else {
        assert.equal(
          response.statusCode,
          429,
          "The sixth attempt should be rate limited.",
        );
      }
    }

    console.log("[PASS] First five login attempts are processed.");
    console.log("[PASS] Sixth login attempt receives HTTP 429.");
  } finally {
    await app.close();
  }
};

const run = async (): Promise<void> => {
  user.passwordHash = await new Argon2PasswordHasher().hash(TEST_PASSWORD);

  await runHttpFlowChecks();
  await runProductionCookieChecks();
  await runRateLimitChecks();

  console.log("===== ALL AUTH HTTP CHECKS PASSED =====");
};

run().catch((error: unknown) => {
  console.error("Auth HTTP verification failed:", error);
  process.exitCode = 1;
});
