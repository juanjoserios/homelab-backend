import { sql } from "drizzle-orm";

import {
  pgTable,
  uuid,
  varchar,
  timestamp,
  foreignKey,
  unique,
  uniqueIndex,
  index,
  check,
} from "drizzle-orm/pg-core";

import { homes } from "./homes.js";
import { spaces } from "./spaces.js";

export const devices = pgTable(
  "devices",
  {
    id: uuid("id").defaultRandom().primaryKey(),

    homeId: uuid("home_id").notNull(),

    currentSpaceId: uuid("current_space_id"),

    deviceKey: varchar("device_key", { length: 120 }).notNull(),

    name: varchar("name", { length: 120 }).notNull(),

    manufacturer: varchar("manufacturer", { length: 120 }),

    model: varchar("model", { length: 120 }),

    firmwareVersion: varchar("firmware_version", { length: 50 }),

    protocolVersion: varchar("protocol_version", { length: 30 }),

    status: varchar("status", { length: 20 })
      .notNull()
      .default("OFFLINE"),

    lastSeenAt: timestamp("last_seen_at", {
      withTimezone: true,
      mode: "date",
    }),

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
  },
  (table) => [
    foreignKey({
      name: "devices_home_fk",
      columns: [table.homeId],
      foreignColumns: [homes.id],
    }),

    foreignKey({
      name: "devices_home_space_fk",
      columns: [table.homeId, table.currentSpaceId],
      foreignColumns: [spaces.homeId, spaces.id],
    }),

    unique("devices_home_id_id_uq").on(table.homeId, table.id),

    uniqueIndex("devices_home_device_key_active_uq")
      .on(table.homeId, table.deviceKey)
      .where(sql`${table.deletedAt} IS NULL`),

    index("devices_current_space_idx").on(table.currentSpaceId),

    check(
      "devices_status_ck",
      sql`${table.status} IN ('ONLINE', 'OFFLINE', 'UNAVAILABLE')`,
    ),
  ],
);
