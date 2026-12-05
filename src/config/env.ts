import "dotenv/config";

import { z } from "zod";

const envSchema = z.object({
  NODE_ENV: z
    .enum(["development", "production", "test"])
    .default("development"),

  HOST: z.string().min(1).default("127.0.0.1"),

  PORT: z.coerce.number().int().min(1).max(65535).default(3000),

  FRONTEND_ORIGIN: z
    .string()
    .url()
    .default("http://localhost:5173")
    .transform((value) => new URL(value).origin),

  DATABASE_HOST: z.string().min(1),

  DATABASE_PORT: z.coerce.number().int().min(1).max(65535),

  DATABASE_NAME: z.string().min(1),

  DATABASE_USER: z.string().min(1),

  DATABASE_PASSWORD_FILE: z.string().min(1),

  DATABASE_SSL: z
    .enum(["true", "false"])
    .default("false")
    .transform((value) => value === "true"),

  MQTT_HOST: z.string().min(1).default("127.0.0.1"),

  MQTT_PORT: z.coerce.number().int().min(1).max(65535).default(1883),

  MQTT_BACKEND_USERNAME: z.string().min(1).default("homelab_backend"),

  MQTT_BACKEND_CLIENT_ID: z.string().min(1).default("homelab-backend"),

  MQTT_BACKEND_PASSWORD_FILE: z.string().min(1),

  MQTT_PROVISIONER_USERNAME: z
    .string()
    .min(1)
    .default("homelab_provisioner"),

  MQTT_PROVISIONER_CLIENT_ID: z
    .string()
    .min(1)
    .default("homelab-provisioner"),

  MQTT_PROVISIONER_PASSWORD_FILE: z.string().min(1),

  MQTT_CONNECT_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .min(1000)
    .max(60000)
    .default(10000),

  MQTT_RECONNECT_PERIOD_MS: z.coerce
    .number()
    .int()
    .min(250)
    .max(60000)
    .default(2000),

  RECONCILIATION_ENABLED: z
    .enum(["true", "false"])
    .default("true")
    .transform((value) => value === "true"),

  RECONCILIATION_INTERVAL_MS: z.coerce
    .number()
    .int()
    .min(5000)
    .max(3600000)
    .default(60000),

  RECONCILIATION_STALE_AFTER_MS: z.coerce
    .number()
    .int()
    .min(30000)
    .max(86400000)
    .default(300000),

  RECONCILIATION_BATCH_SIZE: z.coerce
    .number()
    .int()
    .min(1)
    .max(500)
    .default(100),
});

export const env = envSchema.parse(process.env);
