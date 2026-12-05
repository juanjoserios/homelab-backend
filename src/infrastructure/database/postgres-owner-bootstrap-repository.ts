import type { Pool } from "pg";

import { pool } from "../../database/client.js";

import type {
  CreateInitialOwnerInput,
  CreatedInitialOwner,
  OwnerBootstrapRepository,
} from "../../application/ports/owner-bootstrap-repository.js";

export class PostgresOwnerBootstrapRepository
  implements OwnerBootstrapRepository
{
  constructor(
    private readonly database: Pool = pool,
  ) {}

  async createInitialOwner(
    input: CreateInitialOwnerInput,
  ): Promise<CreatedInitialOwner> {
    const client = await this.database.connect();
    let transactionStarted = false;

    try {
      await client.query("BEGIN");
      transactionStarted = true;

      await client.query(
        "SELECT pg_advisory_xact_lock($1, $2)",
        [731942, 1],
      );

      const countResult = await client.query<{
        user_count: string;
      }>(
        "SELECT COUNT(*)::text AS user_count FROM users",
      );

      if (Number(countResult.rows[0]?.user_count ?? "0") !== 0) {
        throw new Error(
          "Owner bootstrap denied: the users table is not empty.",
        );
      }

      const userResult = await client.query<{ id: string }>(
        `INSERT INTO users
           (email, password_hash, display_name)
         VALUES ($1, $2, $3)
         RETURNING id`,
        [
          input.email,
          input.passwordHash,
          input.displayName,
        ],
      );

      const userId = userResult.rows[0]?.id;

      if (!userId) {
        throw new Error("Unable to create the initial owner user.");
      }

      const homeResult = await client.query<{ id: string }>(
        `INSERT INTO homes
           (name, timezone)
         VALUES ($1, $2)
         RETURNING id`,
        [
          input.homeName,
          input.timezone,
        ],
      );

      const homeId = homeResult.rows[0]?.id;

      if (!homeId) {
        throw new Error("Unable to create the initial home.");
      }

      await client.query(
        `INSERT INTO home_memberships
           (home_id, user_id, role, status)
         VALUES ($1, $2, 'OWNER', 'ACTIVE')`,
        [homeId, userId],
      );

      await client.query("COMMIT");
      transactionStarted = false;

      return {
        userId,
        homeId,
      };
    } catch (error) {
      if (transactionStarted) {
        await client.query("ROLLBACK").catch(() => undefined);
      }

      throw error;
    } finally {
      client.release();
    }
  }
}
