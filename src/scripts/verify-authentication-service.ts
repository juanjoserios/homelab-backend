import assert from "node:assert/strict";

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
  AuthenticationService,
} from "../application/auth/authentication-service.js";

import {
  Argon2PasswordHasher,
} from "../infrastructure/crypto/argon2-password-hasher.js";

import {
  NodeOpaqueTokenService,
} from "../infrastructure/crypto/node-opaque-token-service.js";

class InMemoryAuthUserRepository implements AuthUserRepository {
  constructor(
    readonly user: AuthUserRecord,
  ) {}

  async findActiveByEmail(
    email: string,
  ): Promise<AuthUserRecord | null> {
    return email === this.user.email.toLowerCase()
      ? this.user
      : null;
  }
}

interface StoredSession extends CreateAuthSessionInput {
  id: string;
  lastUsedAt: Date;
  revokedAt: Date | null;
}

class InMemoryAuthSessionRepository implements AuthSessionRepository {
  readonly records: StoredSession[] = [];

  constructor(
    private readonly user: AuthUserRecord,
  ) {}

  async create(input: CreateAuthSessionInput): Promise<void> {
    assert.equal(input.userId, this.user.id);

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
    const record = this.records.find(
      (item) =>
        item.tokenHash === tokenHash &&
        item.revokedAt === null &&
        item.expiresAt.getTime() > now.getTime(),
    );

    if (!record) {
      return null;
    }

    return {
      sessionId: record.id,
      userId: this.user.id,
      email: this.user.email,
      displayName: this.user.displayName,
      csrfTokenHash: record.csrfTokenHash,
      expiresAt: record.expiresAt,
      lastUsedAt: record.lastUsedAt,
    };
  }

  async touchLastUsed(
    sessionId: string,
    now: Date,
  ): Promise<boolean> {
    const record = this.records.find(
      (item) =>
        item.id === sessionId &&
        item.revokedAt === null &&
        item.expiresAt.getTime() > now.getTime(),
    );

    if (!record) {
      return false;
    }

    record.lastUsedAt = now;
    return true;
  }

  async revokeByTokenHash(
    tokenHash: string,
    revokedAt: Date,
  ): Promise<boolean> {
    const record = this.records.find(
      (item) =>
        item.tokenHash === tokenHash &&
        item.revokedAt === null,
    );

    if (!record) {
      return false;
    }

    record.revokedAt = revokedAt;
    return true;
  }
}

const run = async (): Promise<void> => {
  console.log("===== AUTHENTICATION SERVICE VERIFICATION =====");

  const passwordHasher = new Argon2PasswordHasher();
  const tokens = new NodeOpaqueTokenService();

  const password = "HomeLab-Test-Password-2026!";

  const user: AuthUserRecord = {
    id: "00000000-0000-4000-8000-000000000001",
    email: "owner@homelab.test",
    passwordHash: await passwordHasher.hash(password),
    displayName: "HomeLab Owner",
  };

  assert.ok(user.passwordHash.startsWith("$argon2id$"));
  assert.notEqual(user.passwordHash, password);
  console.log("[PASS] Password stored as Argon2id hash.");

  const users = new InMemoryAuthUserRepository(user);
  const sessions = new InMemoryAuthSessionRepository(user);

  let currentTime = new Date("2026-12-05T12:00:00.000Z");

  const service = new AuthenticationService(
    users,
    sessions,
    passwordHasher,
    tokens,
    {
      sessionTtlMs: 7 * 24 * 60 * 60 * 1000,
      now: () => new Date(currentTime),
    },
  );

  const unknownUser = await service.login({
    email: "unknown@homelab.test",
    password,
  });

  assert.equal(unknownUser, null);
  assert.equal(sessions.records.length, 0);
  console.log("[PASS] Unknown user rejected.");

  const wrongPassword = await service.login({
    email: user.email,
    password: "Incorrect-Password!",
  });

  assert.equal(wrongPassword, null);
  assert.equal(sessions.records.length, 0);
  console.log("[PASS] Incorrect password rejected.");

  const login = await service.login({
    email: "OWNER@HOMELAB.TEST",
    password,
  });

  assert.ok(login);
  assert.equal(login.user.id, user.id);
  assert.equal(login.user.email, user.email);
  assert.notEqual(login.sessionToken, login.csrfToken);
  assert.match(login.sessionToken, /^[A-Za-z0-9_-]{43}$/);
  assert.match(login.csrfToken, /^[A-Za-z0-9_-]{43}$/);

  assert.equal(
    login.expiresAt.getTime() - currentTime.getTime(),
    7 * 24 * 60 * 60 * 1000,
  );

  assert.equal(sessions.records.length, 1);
  assert.equal(
    sessions.records[0]?.tokenHash,
    tokens.hash(login.sessionToken),
  );
  assert.equal(
    sessions.records[0]?.csrfTokenHash,
    tokens.hash(login.csrfToken),
  );

  assert.equal(
    sessions.records[0]?.tokenHash.includes(login.sessionToken),
    false,
  );

  assert.equal(
    sessions.records[0]?.csrfTokenHash.includes(login.csrfToken),
    false,
  );

  console.log("[PASS] Login creates independent opaque session and CSRF tokens.");
  console.log("[PASS] Only token hashes are persisted.");

  const wrongCsrfToken = tokens.generate();

  const csrfRejected = await service.authenticate(
    login.sessionToken,
    wrongCsrfToken,
  );

  assert.equal(csrfRejected, null);
  console.log("[PASS] Invalid CSRF token rejected.");

  const authenticatedWithCsrf = await service.authenticate(
    login.sessionToken,
    login.csrfToken,
  );

  assert.ok(authenticatedWithCsrf);
  assert.equal(authenticatedWithCsrf.user.id, user.id);
  assert.equal(
    authenticatedWithCsrf.expiresAt.getTime(),
    login.expiresAt.getTime(),
  );
  console.log("[PASS] Valid session and CSRF token accepted.");

  const authenticatedReadOnly = await service.authenticate(
    login.sessionToken,
  );

  assert.ok(authenticatedReadOnly);
  console.log("[PASS] Session authentication works without CSRF for read-only requests.");

  const revoked = await service.logout(login.sessionToken);

  assert.equal(revoked, true);
  assert.equal(
    await service.authenticate(login.sessionToken),
    null,
  );

  const repeatedRevocation = await service.logout(login.sessionToken);

  assert.equal(repeatedRevocation, false);
  console.log("[PASS] Logout revokes the session and is idempotent.");

  const secondLogin = await service.login({
    email: user.email,
    password,
  });

  assert.ok(secondLogin);

  currentTime = new Date(
    secondLogin.expiresAt.getTime() + 1,
  );

  const expiredSession = await service.authenticate(
    secondLogin.sessionToken,
  );

  assert.equal(expiredSession, null);
  console.log("[PASS] Expired session rejected.");

  console.log("===== ALL AUTHENTICATION CHECKS PASSED =====");
};

run().catch((error: unknown) => {
  console.error("Authentication verification failed:", error);
  process.exitCode = 1;
});
