import { z } from "zod";

import type {
  OwnerBootstrapRepository,
} from "../ports/owner-bootstrap-repository.js";

import type {
  PasswordHasher,
} from "../ports/password-hasher.js";

const inputSchema = z.object({
  email: z.string().trim().toLowerCase().email().max(254),
  password: z.string().min(12),
  displayName: z.string().trim().min(1).max(120),
  homeName: z.string().trim().min(1).max(120),
  timezone: z.string().trim().min(1).max(64),
}).strict();

export interface BootstrapOwnerInput {
  email: string;
  password: string;
  displayName: string;
  homeName: string;
  timezone: string;
}

export class OwnerBootstrapService {
  constructor(
    private readonly repository: OwnerBootstrapRepository,
    private readonly passwordHasher: PasswordHasher,
  ) {}

  async bootstrap(
    input: BootstrapOwnerInput,
  ): Promise<{ userId: string; homeId: string }> {
    const parsed = inputSchema.safeParse(input);

    if (!parsed.success) {
      throw new Error(
        `Invalid bootstrap input: ${parsed.error.issues
          .map((issue) => issue.path.join("."))
          .join(", ")}`,
      );
    }

    if (
      new TextEncoder().encode(parsed.data.password).length > 1024
    ) {
      throw new Error("Password exceeds the maximum allowed size.");
    }

    try {
      new Intl.DateTimeFormat("en-US", {
        timeZone: parsed.data.timezone,
      });
    } catch {
      throw new Error("Invalid IANA timezone.");
    }

    const passwordHash = await this.passwordHasher.hash(
      parsed.data.password,
    );

    return this.repository.createInitialOwner({
      email: parsed.data.email,
      passwordHash,
      displayName: parsed.data.displayName,
      homeName: parsed.data.homeName,
      timezone: parsed.data.timezone,
    });
  }
}
