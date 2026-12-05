import { sql } from "drizzle-orm";

import {
  pgTable,
  bigserial,
  uuid,
  numeric,
  boolean,
  varchar,
  text,
  jsonb,
  timestamp,
  foreignKey,
  index,
  check,
} from "drizzle-orm/pg-core";

import { deviceCapabilities } from "./capabilities.js";
import { spaces } from "./spaces.js";

export const measurements = pgTable(
  "measurements",
  {
    id: bigserial("id", {
      mode: "number",
    }).primaryKey(),

    homeId: uuid("home_id").notNull(),

    capabilityId: uuid("capability_id").notNull(),

    spaceIdAtMeasurement: uuid("space_id_at_measurement"),

    valueNumeric: numeric("value_numeric", {
      precision: 18,
      scale: 6,
    }),

    valueBoolean: boolean("value_boolean"),

    valueText: text("value_text"),

    valueJson: jsonb("value_json").$type<unknown>(),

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

    source: varchar("source", { length: 20 }).notNull(),

    quality: varchar("quality", { length: 20 })
      .notNull()
      .default("VALID"),
  },
  (table) => [
    foreignKey({
      name: "measurements_home_capability_fk",
      columns: [table.homeId, table.capabilityId],
      foreignColumns: [
        deviceCapabilities.homeId,
        deviceCapabilities.id,
      ],
    }),

    foreignKey({
      name: "measurements_home_space_fk",
      columns: [table.homeId, table.spaceIdAtMeasurement],
      foreignColumns: [spaces.homeId, spaces.id],
    }),

    index("measurements_capability_measured_at_idx").on(
      table.capabilityId,
      table.measuredAt.desc(),
    ),

    index("measurements_home_measured_at_idx").on(
      table.homeId,
      table.measuredAt.desc(),
    ),

    check(
      "measurements_exactly_one_value_ck",
      sql`num_nonnulls(
        ${table.valueNumeric},
        ${table.valueBoolean},
        ${table.valueText},
        ${table.valueJson}
      ) = 1`,
    ),

    check(
      "measurements_source_ck",
      sql`${table.source} IN ('SIMULATED', 'PHYSICAL')`,
    ),

    check(
      "measurements_quality_ck",
      sql`${table.quality} IN ('VALID', 'SUSPECT', 'INVALID')`,
    ),
  ],
);
