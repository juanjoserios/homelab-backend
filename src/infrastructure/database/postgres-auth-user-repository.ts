import { and, isNull, sql } from "drizzle-orm";

import { db } from "../../database/client.js";
import { users } from "../../database/schema/users.js";

import type {
  AuthUserRecord,
  AuthUserRepository,
} from "../../application/ports/auth-user-repository.js";

export class PostgresAuthUserRepository
  implements AuthUserRepository
{
  constructor(
    private readonly database: typeof db = db,
  ) {}

  async findActiveByEmail(
    email: string,
  ): Promise<AuthUserRecord | null> {
    const normalizedEmail = email.trim().toLowerCase();

    const rows = await this.database
      .select({
        id: users.id,
        email: users.email,
        passwordHash: users.passwordHash,
        displayName: users.displayName,
      })
      .from(users)
      .where(
        and(
          sql`lower(${users.email}) = ${normalizedEmail}`,
          isNull(users.deletedAt),
        ),
      )
      .limit(1);

    return rows[0] ?? null;
  }
}
