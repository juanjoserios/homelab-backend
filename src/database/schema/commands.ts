import { sql } from "drizzle-orm";

import {
  pgTable,
  uuid,
  varchar,
  jsonb,
  text,
  timestamp,
  integer,
  primaryKey,
  foreignKey,
  unique,
  uniqueIndex,
  index,
  check,
} from "drizzle-orm/pg-core";

import { homeMemberships } from "./homes.js";
import { deviceCapabilities } from "./capabilities.js";

export const commands = pgTable(
  "commands",
  {
    id: uuid("id").defaultRandom().primaryKey(),

    homeId: uuid("home_id").notNull(),

    capabilityId: uuid("capability_id").notNull(),

    requestedByUserId: uuid("requested_by_user_id"),

    idempotencyKey: varchar("idempotency_key", {
      length: 120,
    }),

    desiredValue: jsonb("desired_value")
      .$type<unknown>()
      .notNull(),

    status: varchar("status", { length: 20 })
      .notNull()
      .default("PENDING"),

    createdAt: timestamp("created_at", {
      withTimezone: true,
      mode: "date",
    })
      .notNull()
      .defaultNow(),

    sentAt: timestamp("sent_at", {
      withTimezone: true,
      mode: "date",
    }),

    completedAt: timestamp("completed_at", {
      withTimezone: true,
      mode: "date",
    }),

    errorCode: varchar("error_code", { length: 80 }),

    errorMessage: text("error_message"),
  },
  (table) => [
    foreignKey({
      name: "commands_home_capability_fk",
      columns: [table.homeId, table.capabilityId],
      foreignColumns: [
        deviceCapabilities.homeId,
        deviceCapabilities.id,
      ],
    }),

    foreignKey({
      name: "commands_home_requester_fk",
      columns: [table.homeId, table.requestedByUserId],
      foreignColumns: [
        homeMemberships.homeId,
        homeMemberships.userId,
      ],
    }),

    unique("commands_home_id_id_uq").on(
      table.homeId,
      table.id,
    ),

    uniqueIndex("commands_home_idempotency_key_uq")
      .on(table.homeId, table.idempotencyKey)
      .where(sql`${table.idempotencyKey} IS NOT NULL`),

    index("commands_home_created_at_idx").on(
      table.homeId,
      table.createdAt.desc(),
    ),

    index("commands_status_created_at_idx").on(
      table.status,
      table.createdAt,
    ),

    check(
      "commands_status_ck",
      sql`${table.status} IN (
        'PENDING',
        'SENT',
        'ACKNOWLEDGED',
        'FAILED',
        'CANCELLED',
        'TIMEOUT'
      )`,
    ),
  ],
);

export const commandEvents = pgTable(
  "command_events",
  {
    commandId: uuid("command_id").notNull(),

    homeId: uuid("home_id").notNull(),

    sequence: integer("sequence").notNull(),

    status: varchar("status", { length: 20 }).notNull(),

    occurredAt: timestamp("occurred_at", {
      withTimezone: true,
      mode: "date",
    })
      .notNull()
      .defaultNow(),

    details: jsonb("details")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),

    actorUserId: uuid("actor_user_id"),
  },
  (table) => [
    primaryKey({
      name: "command_events_pk",
      columns: [table.commandId, table.sequence],
    }),

    foreignKey({
      name: "command_events_home_command_fk",
      columns: [table.homeId, table.commandId],
      foreignColumns: [commands.homeId, commands.id],
    }),

    foreignKey({
      name: "command_events_home_actor_fk",
      columns: [table.homeId, table.actorUserId],
      foreignColumns: [
        homeMemberships.homeId,
        homeMemberships.userId,
      ],
    }),

    check(
      "command_events_sequence_ck",
      sql`${table.sequence} > 0`,
    ),

    check(
      "command_events_status_ck",
      sql`${table.status} IN (
        'PENDING',
        'SENT',
        'ACKNOWLEDGED',
        'FAILED',
        'CANCELLED',
        'TIMEOUT'
      )`,
    ),
  ],
);
