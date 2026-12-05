import { readFileSync } from "node:fs";

import { defineConfig } from "drizzle-kit";

import { env } from "./src/config/env.js";

const databasePassword = readFileSync(
  env.DATABASE_PASSWORD_FILE,
  "utf8",
).trim();

if (databasePassword.length === 0) {
  throw new Error("The PostgreSQL password file is empty.");
}

export default defineConfig({
  schema: "./src/database/schema/index.ts",
  out: "./src/database/migrations",
  dialect: "postgresql",

  dbCredentials: {
    host: env.DATABASE_HOST,
    port: env.DATABASE_PORT,
    user: env.DATABASE_USER,
    password: databasePassword,
    database: env.DATABASE_NAME,
    ssl: env.DATABASE_SSL,
  },

  strict: true,
  verbose: true,
});
