import { readFileSync } from "node:fs";

import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";

import { env } from "../config/env.js";

const databasePassword = readFileSync(
  env.DATABASE_PASSWORD_FILE,
  "utf8",
).trim();

if (databasePassword.length === 0) {
  throw new Error("The PostgreSQL password file is empty.");
}

export const pool = new Pool({
  host: env.DATABASE_HOST,
  port: env.DATABASE_PORT,
  database: env.DATABASE_NAME,
  user: env.DATABASE_USER,
  password: databasePassword,
  ssl: env.DATABASE_SSL,
  max: 10,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 5_000,
  application_name: "homelab-backend",
});

pool.on("error", (error) => {
  console.error("Unexpected PostgreSQL pool error:", error);
});

export const db = drizzle(pool);
