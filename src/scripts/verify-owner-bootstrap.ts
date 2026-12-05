import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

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

const password = "HomeLab-Bootstrap-Test-2026!";
const email = `bootstrap-${randomUUID()}@homelab.test`;

let createdUserId: string | undefined;
let createdHomeId: string | undefined;

const run = async (): Promise<void> => {
  if (env.DATABASE_NAME !== "homelab_migration_test") {
    throw new Error(
      `Unsafe database selected: ${env.DATABASE_NAME}. ` +
      "Only homelab_migration_test is allowed.",
    );
  }

  console.log("===== OWNER BOOTSTRAP VERIFICATION =====");
  console.log(`Database: ${env.DATABASE_NAME}`);

  try {
    const initialCount = await pool.query<{ count: string }>(
      "SELECT COUNT(*)::text AS count FROM users",
    );

    assert.equal(
      Number(initialCount.rows[0]?.count ?? "0"),
      0,
      "Test database must have an empty users table.",
    );

    console.log("[PASS] Test database starts without users.");

    const service = new OwnerBootstrapService(
      new PostgresOwnerBootstrapRepository(pool),
      new Argon2PasswordHasher(),
    );

    const result = await service.bootstrap({
      email,
      password,
      displayName: "Bootstrap Verification",
      homeName: "Bootstrap Verification Home",
      timezone: "America/Argentina/Cordoba",
    });

    createdUserId = result.userId;
    createdHomeId = result.homeId;

    assert.ok(createdUserId);
    assert.ok(createdHomeId);

    console.log("[PASS] Initial owner and home created.");

    const records = await pool.query<{
      email: string;
      password_hash: string;
      display_name: string;
      home_name: string;
      timezone: string;
      role: string;
      status: string;
    }>(
      `SELECT
         u.email,
         u.password_hash,
         u.display_name,
         h.name AS home_name,
         h.timezone,
         hm.role,
         hm.status
       FROM users u
       INNER JOIN home_memberships hm
         ON hm.user_id = u.id
       INNER JOIN homes h
         ON h.id = hm.home_id
       WHERE u.id = $1 AND h.id = $2`,
      [createdUserId, createdHomeId],
    );

    assert.equal(records.rowCount, 1);

    const record = records.rows[0];

    assert.ok(record);
    assert.equal(record.email, email);
    assert.equal(record.display_name, "Bootstrap Verification");
    assert.equal(record.home_name, "Bootstrap Verification Home");
    assert.equal(record.timezone, "America/Argentina/Cordoba");
    assert.equal(record.role, "OWNER");
    assert.equal(record.status, "ACTIVE");

    assert.ok(record.password_hash.startsWith("$argon2id$"));
    assert.notEqual(record.password_hash, password);

    const hasher = new Argon2PasswordHasher();

    assert.equal(
      await hasher.verify(password, record.password_hash),
      true,
    );

    console.log("[PASS] User, home, and OWNER membership are consistent.");
    console.log("[PASS] Password is stored as a verifiable Argon2id hash.");

    await assert.rejects(
      service.bootstrap({
        email: `second-${email}`,
        password,
        displayName: "Second Owner",
        homeName: "Second Home",
        timezone: "America/Argentina/Cordoba",
      }),
      /users table is not empty/,
    );

    const countAfterSecondAttempt = await pool.query<{
      count: string;
    }>(
      "SELECT COUNT(*)::text AS count FROM users",
    );

    assert.equal(
      Number(countAfterSecondAttempt.rows[0]?.count ?? "0"),
      1,
    );

    console.log("[PASS] Second bootstrap attempt rejected.");
    console.log("[PASS] Second attempt did not create another user.");

    console.log("===== ALL OWNER BOOTSTRAP CHECKS PASSED =====");
  } finally {
    if (createdUserId) {
      await pool.query(
        "DELETE FROM home_memberships WHERE user_id = $1",
        [createdUserId],
      );
    }

    if (createdHomeId) {
      await pool.query(
        "DELETE FROM homes WHERE id = $1",
        [createdHomeId],
      );
    }

    if (createdUserId) {
      await pool.query(
        "DELETE FROM users WHERE id = $1",
        [createdUserId],
      );
    }

    if (createdUserId) {
      const remaining = await pool.query(
        "SELECT id FROM users WHERE id = $1",
        [createdUserId],
      );

      assert.equal(remaining.rowCount, 0);
      console.log("[CLEANUP] Temporary owner and home removed.");
    }

    await pool.end();
  }
};

run().catch((error: unknown) => {
  console.error("Owner bootstrap verification failed:", error);
  process.exitCode = 1;
});
