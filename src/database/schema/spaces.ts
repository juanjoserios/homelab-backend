import { sql } from "drizzle-orm";

import {
  pgTable,
  uuid,
  varchar,
  text,
  timestamp,
  foreignKey,
  unique,
  uniqueIndex,
} from "drizzle-orm/pg-core";

import { homes } from "./homes.js";

export const spaces = pgTable(
  "spaces",
  {
    id: uuid("id").defaultRandom().primaryKey(),

    homeId: uuid("home_id").notNull(),

    name: varchar("name", { length: 120 }).notNull(),

    description: text("description"),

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
      name: "spaces_home_fk",
      columns: [table.homeId],
      foreignColumns: [homes.id],
    }),

    unique("spaces_home_id_id_uq").on(table.homeId, table.id),

    uniqueIndex("spaces_home_name_active_uq")
      .on(table.homeId, sql`lower(${table.name})`)
      .where(sql`${table.deletedAt} IS NULL`),
  ],
);
