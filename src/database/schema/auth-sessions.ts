import { sql } from "drizzle-orm";

import {
  pgTable,
  uuid,
  varchar,
  timestamp,
  foreignKey,
  uniqueIndex,
  index,
  check,
} from "drizzle-orm/pg-core";

import { users } from "./users.js";

export const authSessions = pgTable(
  "auth_sessions",
  {
    id: uuid("id").defaultRandom().primaryKey(),

    userId: uuid("user_id").notNull(),

    tokenHash: varchar("token_hash", { length: 64 }).notNull(),

    csrfTokenHash: varchar("csrf_token_hash", { length: 64 }).notNull(),

    createdAt: timestamp("created_at", {
      withTimezone: true,
      mode: "date",
    })
      .notNull()
      .defaultNow(),

    lastUsedAt: timestamp("last_used_at", {
      withTimezone: true,
      mode: "date",
    })
      .notNull()
      .defaultNow(),

    expiresAt: timestamp("expires_at", {
      withTimezone: true,
      mode: "date",
    }).notNull(),

    revokedAt: timestamp("revoked_at", {
      withTimezone: true,
      mode: "date",
    }),
  },
  (table) => [
    foreignKey({
      name: "auth_sessions_user_fk",
      columns: [table.userId],
      foreignColumns: [users.id],
    }),

    uniqueIndex("auth_sessions_token_hash_uq")
      .on(table.tokenHash),

    index("auth_sessions_user_created_idx")
      .on(table.userId, table.createdAt),

    index("auth_sessions_expires_idx")
      .on(table.expiresAt),

    index("auth_sessions_user_active_idx")
      .on(table.userId, table.expiresAt)
      .where(sql`${table.revokedAt} IS NULL`),

    check(
      "auth_sessions_token_hash_ck",
      sql`length(${table.tokenHash}) = 64`,
    ),

    check(
      "auth_sessions_csrf_token_hash_ck",
      sql`length(${table.csrfTokenHash}) = 64`,
    ),

    check(
      "auth_sessions_expiration_ck",
      sql`${table.expiresAt} > ${table.createdAt}`,
    ),
  ],
);
