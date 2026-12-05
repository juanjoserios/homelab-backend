import argon2 from "argon2";

import type {
  PasswordHasher,
} from "../../application/ports/password-hasher.js";

const ARGON2_OPTIONS = {
  type: argon2.argon2id,
  memoryCost: 19_456,
  timeCost: 2,
  parallelism: 1,
} as const;

const MAX_PASSWORD_BYTES = 1024;

export class Argon2PasswordHasher implements PasswordHasher {
  async hash(password: string): Promise<string> {
    this.validatePasswordSize(password);

    return argon2.hash(password, ARGON2_OPTIONS);
  }

  async verify(
    password: string,
    encodedHash: string,
  ): Promise<boolean> {
    if (
      typeof password !== "string" ||
      typeof encodedHash !== "string" ||
      password.length === 0 ||
      new TextEncoder().encode(password).length > MAX_PASSWORD_BYTES
    ) {
      return false;
    }

    try {
      return await argon2.verify(encodedHash, password);
    } catch {
      return false;
    }
  }

  private validatePasswordSize(password: string): void {
    if (password.length === 0) {
      throw new Error("Password cannot be empty.");
    }

    if (
      new TextEncoder().encode(password).length > MAX_PASSWORD_BYTES
    ) {
      throw new Error("Password exceeds the maximum allowed size.");
    }
  }
}
