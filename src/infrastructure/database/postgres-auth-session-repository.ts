import {
  and,
  eq,
  gt,
  isNull,
} from "drizzle-orm";

import { db } from "../../database/client.js";

import {
  authSessions,
} from "../../database/schema/auth-sessions.js";

import {
  users,
} from "../../database/schema/users.js";

import type {
  ActiveAuthSession,
  AuthSessionRepository,
  CreateAuthSessionInput,
} from "../../application/ports/auth-session-repository.js";

export class PostgresAuthSessionRepository
  implements AuthSessionRepository
{
  constructor(
    private readonly database: typeof db = db,
  ) {}

  async create(
    input: CreateAuthSessionInput,
  ): Promise<void> {
    await this.database
      .insert(authSessions)
      .values({
        userId: input.userId,
        tokenHash: input.tokenHash,
        csrfTokenHash: input.csrfTokenHash,
        expiresAt: input.expiresAt,
      });
  }

  async findActiveByTokenHash(
    tokenHash: string,
    now: Date,
  ): Promise<ActiveAuthSession | null> {
    const rows = await this.database
      .select({
        sessionId: authSessions.id,
        userId: users.id,
        email: users.email,
        displayName: users.displayName,
        csrfTokenHash: authSessions.csrfTokenHash,
        expiresAt: authSessions.expiresAt,
        lastUsedAt: authSessions.lastUsedAt,
      })
      .from(authSessions)
      .innerJoin(
        users,
        eq(authSessions.userId, users.id),
      )
      .where(
        and(
          eq(authSessions.tokenHash, tokenHash),
          isNull(authSessions.revokedAt),
          gt(authSessions.expiresAt, now),
          isNull(users.deletedAt),
        ),
      )
      .limit(1);

    return rows[0] ?? null;
  }

  async touchLastUsed(
    sessionId: string,
    now: Date,
  ): Promise<boolean> {
    const updated = await this.database
      .update(authSessions)
      .set({
        lastUsedAt: now,
      })
      .where(
        and(
          eq(authSessions.id, sessionId),
          isNull(authSessions.revokedAt),
          gt(authSessions.expiresAt, now),
        ),
      )
      .returning({
        id: authSessions.id,
      });

    return updated.length > 0;
  }

  async revokeByTokenHash(
    tokenHash: string,
    revokedAt: Date,
  ): Promise<boolean> {
    const updated = await this.database
      .update(authSessions)
      .set({
        revokedAt,
      })
      .where(
        and(
          eq(authSessions.tokenHash, tokenHash),
          isNull(authSessions.revokedAt),
        ),
      )
      .returning({
        id: authSessions.id,
      });

    return updated.length > 0;
  }
}
