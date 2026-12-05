import { createInterface } from "node:readline/promises";

import { env } from "../config/env.js";
import { pool } from "../database/client.js";

import {
  OwnerBootstrapService,
} from "../application/auth/owner-bootstrap-service.js";

import {
  Argon2PasswordHasher,
} from "../infrastructure/crypto/argon2-password-hasher.js";

import {
  PostgresOwnerBootstrapRepository,
} from "../infrastructure/database/postgres-owner-bootstrap-repository.js";

const ask = async (question: string): Promise<string> => {
  const terminal = createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  try {
    return (await terminal.question(question)).trim();
  } finally {
    terminal.close();
  }
};

const askSecret = async (question: string): Promise<string> => {
  const input = process.stdin;

  if (!input.isTTY) {
    throw new Error(
      "A real interactive terminal is required to enter the password.",
    );
  }

  process.stdout.write(question);
  input.setRawMode(true);
  input.resume();

  return new Promise<string>((resolve, reject) => {
    let value = "";

    const restore = (): void => {
      input.off("data", onData);
      input.setRawMode(false);
      process.stdout.write("\n");
    };

    const onData = (chunk: Buffer): void => {
      for (const character of chunk.toString("utf8")) {
        if (character === "\u0003" || character === "\u0004") {
          restore();
          reject(new Error("Bootstrap cancelled."));
          return;
        }

        if (character === "\r" || character === "\n") {
          restore();
          resolve(value);
          return;
        }

        if (character === "\u007f" || character === "\b") {
          value = Array.from(value).slice(0, -1).join("");
          continue;
        }

        if (character >= " ") {
          value += character;
        }
      }
    };

    input.on("data", onData);
  });
};

const run = async (): Promise<void> => {
  console.log("===== HOMELAB FIRST OWNER BOOTSTRAP =====");
  console.log(`Target database: ${env.DATABASE_NAME}`);
  console.log("This operation is allowed only when the users table is empty.");
  console.log();

  try {
    const confirmation = await ask(
      `Type "${env.DATABASE_NAME}" to confirm the target database: `,
    );

    if (confirmation !== env.DATABASE_NAME) {
      throw new Error("Database confirmation did not match.");
    }

    const email = await ask("Owner email: ");
    const displayName = await ask("Owner display name: ");
    const homeName = await ask("Home name: ");
    const timezone = await ask(
      "Home timezone [America/Argentina/Cordoba]: ",
    ) || "America/Argentina/Cordoba";

    const password = await askSecret("Owner password (hidden): ");
    const passwordConfirmation = await askSecret(
      "Repeat owner password (hidden): ",
    );

    if (password !== passwordConfirmation) {
      throw new Error("Passwords do not match.");
    }

    const service = new OwnerBootstrapService(
      new PostgresOwnerBootstrapRepository(pool),
      new Argon2PasswordHasher(),
    );

    const result = await service.bootstrap({
      email,
      password,
      displayName,
      homeName,
      timezone,
    });

    console.log();
    console.log("===== INITIAL OWNER CREATED =====");
    console.log(`User ID: ${result.userId}`);
    console.log(`Home ID: ${result.homeId}`);
    console.log("Role: OWNER");
    console.log("Membership: ACTIVE");
    console.log("Password: stored as Argon2id hash.");
  } finally {
    await pool.end();
  }
};

run().catch((error: unknown) => {
  console.error("Owner bootstrap failed:", error);
  process.exitCode = 1;
});
