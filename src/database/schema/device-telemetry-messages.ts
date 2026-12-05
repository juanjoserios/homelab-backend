import { sql } from "drizzle-orm";

import {
  pgTable,
  uuid,
  integer,
  varchar,
  timestamp,
  foreignKey,
  uniqueIndex,
  index,
  check,
} from "drizzle-orm/pg-core";

import { devices } from "./devices.js";

export const deviceTelemetryMessages = pgTable(
  "device_telemetry_messages",
  {
    id: uuid("id").defaultRandom().primaryKey(),

    homeId: uuid("home_id").notNull(),

    deviceId: uuid("device_id").notNull(),

    messageId: uuid("message_id").notNull(),

    payloadHash: varchar("payload_hash", {
      length: 64,
    }).notNull(),

    protocolVersion: integer("protocol_version")
      .notNull()
      .default(2),

    measuredAt: timestamp("measured_at", {
      withTimezone: true,
      mode: "date",
    }).notNull(),

    receivedAt: timestamp("received_at", {
      withTimezone: true,
      mode: "date",
    })
      .notNull()
      .defaultNow(),

    measurementCount: integer("measurement_count").notNull(),
  },
  (table) => [
    foreignKey({
      name: "device_telemetry_messages_home_device_fk",
      columns: [table.homeId, table.deviceId],
      foreignColumns: [devices.homeId, devices.id],
    }),

    uniqueIndex("device_telemetry_messages_device_message_uq")
      .on(table.deviceId, table.messageId),

    index("device_telemetry_messages_home_received_idx")
      .on(table.homeId, table.receivedAt.desc()),

    check(
      "device_telemetry_messages_payload_hash_ck",
      sql`length(${table.payloadHash}) = 64`,
    ),

    check(
      "device_telemetry_messages_protocol_version_ck",
      sql`${table.protocolVersion} = 2`,
    ),

    check(
      "device_telemetry_messages_measurement_count_ck",
      sql`${table.measurementCount} BETWEEN 1 AND 100`,
    ),
  ],
);
