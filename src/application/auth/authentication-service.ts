import { randomBytes, timingSafeEqual } from "node:crypto";

import type {
  AuthSessionRepository,
} from "../ports/auth-session-repository.js";

import type {
  AuthUserRepository,
} from "../ports/auth-user-repository.js";

import type {
  OpaqueTokenService,
} from "../ports/opaque-token-service.js";

import type {
  PasswordHasher,
} from "../ports/password-hasher.js";

const DEFAULT_SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_EMAIL_LENGTH = 254;
const MAX_PASSWORD_BYTES = 1024;

const OPAQUE_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export interface LoginCredentials {
  email: string;
  password: string;
}

export interface AuthenticatedUser {
  id: string;
  email: string;
  displayName: string;
}

export interface AuthenticatedSession {
  id: string;
  user: AuthenticatedUser;
  expiresAt: Date;
}

export interface LoginResult {
  sessionToken: string;
  csrfToken: string;
  expiresAt: Date;
  user: AuthenticatedUser;
}

export interface AuthenticationServiceOptions {
  sessionTtlMs?: number;
  now?: () => Date;
}

export class AuthenticationService {
  private readonly sessionTtlMs: number;
  private readonly now: () => Date;
  private dummyPasswordHashPromise?: Promise<string>;

  constructor(
    private readonly users: AuthUserRepository,
    private readonly sessions: AuthSessionRepository,
    private readonly passwordHasher: PasswordHasher,
    private readonly tokens: OpaqueTokenService,
    options: AuthenticationServiceOptions = {},
  ) {
    this.sessionTtlMs =
      options.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS;

    this.now = options.now ?? (() => new Date());

    if (
      !Number.isSafeInteger(this.sessionTtlMs) ||
      this.sessionTtlMs <= 0
    ) {
      throw new Error("Session lifetime must be a positive integer.");
    }
  }

  async prepare(): Promise<void> {
    await this.getDummyPasswordHash();
  }

  async login(
    credentials: LoginCredentials,
  ): Promise<LoginResult | null> {
    const email = credentials.email.trim().toLowerCase();
    const password = credentials.password;

    if (
      email.length === 0 ||
      email.length > MAX_EMAIL_LENGTH ||
      password.length === 0 ||
      new TextEncoder().encode(password).length > MAX_PASSWORD_BYTES
    ) {
      return null;
    }

    const user = await this.users.findActiveByEmail(email);

    if (!user) {
      const dummyHash = await this.getDummyPasswordHash();
      await this.passwordHasher.verify(password, dummyHash);
      return null;
    }

    const passwordMatches = await this.passwordHasher.verify(
      password,
      user.passwordHash,
    );

    if (!passwordMatches) {
      return null;
    }

    const sessionToken = this.tokens.generate();
    const csrfToken = this.tokens.generate();

    if (
      !this.isValidOpaqueToken(sessionToken) ||
      !this.isValidOpaqueToken(csrfToken)
    ) {
      throw new Error("Token service generated an invalid token.");
    }

    const createdAt = this.now();
    const expiresAt = new Date(
      createdAt.getTime() + this.sessionTtlMs,
    );

    await this.sessions.create({
      userId: user.id,
      tokenHash: this.tokens.hash(sessionToken),
      csrfTokenHash: this.tokens.hash(csrfToken),
      expiresAt,
    });

    return {
      sessionToken,
      csrfToken,
      expiresAt,
      user: {
        id: user.id,
        email: user.email,
        displayName: user.displayName,
      },
    };
  }

  async authenticate(
    sessionToken: string | null | undefined,
    csrfToken?: string | null,
  ): Promise<AuthenticatedSession | null> {
    if (!sessionToken || !this.isValidOpaqueToken(sessionToken)) {
      return null;
    }

    const now = this.now();

    const session = await this.sessions.findActiveByTokenHash(
      this.tokens.hash(sessionToken),
      now,
    );

    if (!session) {
      return null;
    }

    if (csrfToken !== undefined) {
      if (!csrfToken || !this.isValidOpaqueToken(csrfToken)) {
        return null;
      }

      const expectedHash = Buffer.from(
        session.csrfTokenHash,
        "hex",
      );

      const providedHash = Buffer.from(
        this.tokens.hash(csrfToken),
        "hex",
      );

      if (
        expectedHash.length !== providedHash.length ||
        !timingSafeEqual(expectedHash, providedHash)
      ) {
        return null;
      }
    }

    const touched = await this.sessions.touchLastUsed(
      session.sessionId,
      now,
    );

    if (!touched) {
      return null;
    }

    return {
      id: session.sessionId,
      user: {
        id: session.userId,
        email: session.email,
        displayName: session.displayName,
      },
      expiresAt: session.expiresAt,
    };
  }

  async logout(
    sessionToken: string | null | undefined,
  ): Promise<boolean> {
    if (!sessionToken || !this.isValidOpaqueToken(sessionToken)) {
      return false;
    }

    return this.sessions.revokeByTokenHash(
      this.tokens.hash(sessionToken),
      this.now(),
    );
  }

  private getDummyPasswordHash(): Promise<string> {
    this.dummyPasswordHashPromise ??= this.passwordHasher.hash(
      randomBytes(32).toString("hex"),
    );

    return this.dummyPasswordHashPromise;
  }

  private isValidOpaqueToken(token: string): boolean {
    return OPAQUE_TOKEN_PATTERN.test(token);
  }
}
