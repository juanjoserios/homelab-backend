export interface CreateAuthSessionInput {
  userId: string;
  tokenHash: string;
  csrfTokenHash: string;
  expiresAt: Date;
}

export interface ActiveAuthSession {
  sessionId: string;
  userId: string;
  email: string;
  displayName: string;
  csrfTokenHash: string;
  expiresAt: Date;
  lastUsedAt: Date;
}

export interface AuthSessionRepository {
  create(input: CreateAuthSessionInput): Promise<void>;

  findActiveByTokenHash(
    tokenHash: string,
    now: Date,
  ): Promise<ActiveAuthSession | null>;

  touchLastUsed(
    sessionId: string,
    now: Date,
  ): Promise<boolean>;

  revokeByTokenHash(
    tokenHash: string,
    revokedAt: Date,
  ): Promise<boolean>;
}
