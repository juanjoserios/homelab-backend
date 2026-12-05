import { sql } from "drizzle-orm";

import {
  pgTable,
  uuid,
  varchar,
  timestamp,
  primaryKey,
  foreignKey,
  check,
  index,
} from "drizzle-orm/pg-core";

import { users } from "./users.js";

export const homes = pgTable("homes", {
  id: uuid("id").defaultRandom().primaryKey(),

  name: varchar("name", { length: 120 }).notNull(),

  timezone: varchar("timezone", { length: 64 })
    .notNull()
    .default("Etc/UTC"),

  createdAt: timestamp("created_at", {
    withTimezone: true,
    mode: "date",
  })
    .notNull()
    .defaultNow(),

  updatedAt: timestamp("updated_at", {
    withTimezone: true,
    mode: "date",
  })
    .notNull()
    .defaultNow(),

  deletedAt: timestamp("deleted_at", {
    withTimezone: true,
    mode: "date",
  }),
});

export const homeMemberships = pgTable(
  "home_memberships",
  {
    homeId: uuid("home_id").notNull(),

    userId: uuid("user_id").notNull(),

    role: varchar("role", { length: 20 }).notNull(),

    status: varchar("status", { length: 20 })
      .notNull()
      .default("INVITED"),

    createdAt: timestamp("created_at", {
      withTimezone: true,
      mode: "date",
    })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    primaryKey({
      name: "home_memberships_pk",
      columns: [table.homeId, table.userId],
    }),

    foreignKey({
      name: "home_memberships_home_fk",
      columns: [table.homeId],
      foreignColumns: [homes.id],
    }),

    foreignKey({
      name: "home_memberships_user_fk",
      columns: [table.userId],
      foreignColumns: [users.id],
    }),

    check(
      "home_memberships_role_ck",
      sql`${table.role} IN ('OWNER', 'ADMIN', 'MEMBER', 'VIEWER')`,
    ),

    check(
      "home_memberships_status_ck",
      sql`${table.status} IN ('INVITED', 'ACTIVE', 'SUSPENDED')`,
    ),

    index("home_memberships_user_idx").on(table.userId),
  ],
);
