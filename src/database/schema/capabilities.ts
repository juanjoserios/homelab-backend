import { sql } from "drizzle-orm";

import {
  pgTable,
  uuid,
  varchar,
  boolean,
  jsonb,
  timestamp,
  primaryKey,
  foreignKey,
  unique,
  uniqueIndex,
  check,
} from "drizzle-orm/pg-core";

import { devices } from "./devices.js";

export const capabilityTypes = pgTable(
  "capability_types",
  {
    code: varchar("code", { length: 50 }).primaryKey(),

    name: varchar("name", { length: 100 }).notNull(),

    dataType: varchar("data_type", { length: 20 }).notNull(),

    unit: varchar("unit", { length: 30 }),

    isControllable: boolean("is_controllable")
      .notNull()
      .default(false),
  },
  (table) => [
    check(
      "capability_types_data_type_ck",
      sql`${table.dataType} IN ('BOOLEAN', 'NUMBER', 'STRING', 'JSON')`,
    ),
  ],
);

export const deviceCapabilities = pgTable(
  "device_capabilities",
  {
    id: uuid("id").defaultRandom().primaryKey(),

    homeId: uuid("home_id").notNull(),

    deviceId: uuid("device_id").notNull(),

    capabilityTypeCode: varchar("capability_type_code", {
      length: 50,
    }).notNull(),

    instanceKey: varchar("instance_key", { length: 80 })
      .notNull()
      .default("default"),

    config: jsonb("config")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),

    enabled: boolean("enabled").notNull().default(true),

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
      name: "device_capabilities_home_device_fk",
      columns: [table.homeId, table.deviceId],
      foreignColumns: [devices.homeId, devices.id],
    }),

    foreignKey({
      name: "device_capabilities_type_fk",
      columns: [table.capabilityTypeCode],
      foreignColumns: [capabilityTypes.code],
    }),

    unique("device_capabilities_home_id_id_uq").on(
      table.homeId,
      table.id,
    ),

    uniqueIndex("device_capabilities_device_type_instance_active_uq")
      .on(
        table.deviceId,
        table.capabilityTypeCode,
        table.instanceKey,
      )
      .where(sql`${table.deletedAt} IS NULL`),

    check(
      "device_capabilities_instance_key_ck",
      sql`length(trim(${table.instanceKey})) > 0`,
    ),
  ],
);

export const deviceCapabilityStates = pgTable(
  "device_capability_states",
  {
    capabilityId: uuid("capability_id").primaryKey(),

    homeId: uuid("home_id").notNull(),

    desiredValue: jsonb("desired_value"),

    reportedValue: jsonb("reported_value"),

    reportedAt: timestamp("reported_at", {
      withTimezone: true,
      mode: "date",
    }),

    updatedAt: timestamp("updated_at", {
      withTimezone: true,
      mode: "date",
    })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    foreignKey({
      name: "device_capability_states_home_capability_fk",
      columns: [table.homeId, table.capabilityId],
      foreignColumns: [
        deviceCapabilities.homeId,
        deviceCapabilities.id,
      ],
    }),
  ],
);
