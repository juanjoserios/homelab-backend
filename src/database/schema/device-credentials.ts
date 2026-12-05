import { sql } from "drizzle-orm";

import {
  pgTable,
  uuid,
  varchar,
  text,
  timestamp,
  foreignKey,
  uniqueIndex,
  index,
  check,
} from "drizzle-orm/pg-core";

import { devices } from "./devices.js";

export const DEVICE_CREDENTIAL_PROVISIONING_STATUSES = [
  "PENDING",
  "ACTIVE",
  "REVOKING",
  "RECONCILING_PENDING",
  "RECONCILING_REVOKING",
  "FAILED",
  "REVOKED",
] as const;

export type DeviceCredentialProvisioningStatus =
  (typeof DEVICE_CREDENTIAL_PROVISIONING_STATUSES)[number];

export const deviceCredentials = pgTable(
  "device_credentials",
  {
    id: uuid("id").defaultRandom().primaryKey(),

    homeId: uuid("home_id").notNull(),

    deviceId: uuid("device_id").notNull(),

    name: varchar("name", { length: 120 }).notNull(),

    tokenHash: varchar("token_hash", { length: 64 }).notNull(),

    provisioningStatus: varchar("provisioning_status", {
      length: 20,
    })
      .$type<DeviceCredentialProvisioningStatus>()
      .notNull()
      .default("PENDING"),

    provisioningError: text("provisioning_error"),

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

    lastUsedAt: timestamp("last_used_at", {
      withTimezone: true,
      mode: "date",
    }),

    expiresAt: timestamp("expires_at", {
      withTimezone: true,
      mode: "date",
    }),

    revokedAt: timestamp("revoked_at", {
      withTimezone: true,
      mode: "date",
    }),
  },
  (table) => [
    foreignKey({
      name: "device_credentials_home_device_fk",
      columns: [table.homeId, table.deviceId],
      foreignColumns: [devices.homeId, devices.id],
    }),

    uniqueIndex("device_credentials_token_hash_uq")
      .on(table.tokenHash),

    uniqueIndex("device_credentials_active_device_uq")
      .on(table.homeId, table.deviceId)
      .where(
        sql`${table.provisioningStatus} = 'ACTIVE' AND ${table.revokedAt} IS NULL`,
      ),

    index("device_credentials_device_idx")
      .on(table.homeId, table.deviceId),

    index("device_credentials_status_created_idx")
      .on(table.provisioningStatus, table.createdAt),

    check(
      "device_credentials_token_hash_ck",
      sql`length(${table.tokenHash}) = 64`,
    ),

    check(
      "device_credentials_provisioning_status_ck",
      sql`${table.provisioningStatus} IN ('PENDING', 'ACTIVE', 'REVOKING', 'RECONCILING_PENDING', 'RECONCILING_REVOKING', 'FAILED', 'REVOKED')`,
    ),
  ],
);
