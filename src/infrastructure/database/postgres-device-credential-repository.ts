import {
  and,
  asc,
  eq,
  inArray,
  isNull,
  lte,
} from "drizzle-orm";

import { db } from "../../database/client.js";

import {
  deviceCredentials,
} from "../../database/schema/device-credentials.js";

import {
  devices,
} from "../../database/schema/devices.js";

import type {
  BeginCredentialRevocationResult,
  CreatePendingDeviceCredentialInput,
  DeviceCredentialRepository,
  StaleDeviceCredential,
} from "../../application/ports/device-credential-repository.js";

export class PostgresDeviceCredentialRepository
  implements DeviceCredentialRepository
{
  constructor(
    private readonly database: typeof db = db,
  ) {}

  async createPending(
    input: CreatePendingDeviceCredentialInput,
  ): Promise<void> {
    await this.database.transaction(async (transaction) => {
      const [device] = await transaction
        .select({
          id: devices.id,
        })
        .from(devices)
        .where(
          and(
            eq(devices.id, input.deviceId),
            eq(devices.homeId, input.homeId),
            isNull(devices.deletedAt),
          ),
        )
        .for("update");

      if (!device) {
        throw new Error(
          "Device does not exist, is deleted, or does not belong to the specified home.",
        );
      }

      const [existingCredential] = await transaction
        .select({
          id: deviceCredentials.id,
        })
        .from(deviceCredentials)
        .where(
          and(
            eq(deviceCredentials.homeId, input.homeId),
            eq(deviceCredentials.deviceId, input.deviceId),
            inArray(deviceCredentials.provisioningStatus, [
              "PENDING",
              "ACTIVE",
              "REVOKING",
              "RECONCILING_PENDING",
              "RECONCILING_REVOKING",
            ]),
            isNull(deviceCredentials.revokedAt),
          ),
        )
        .limit(1);

      if (existingCredential) {
        throw new Error(
          "The device already has an active or pending credential.",
        );
      }

      await transaction
        .insert(deviceCredentials)
        .values({
          id: input.id,
          homeId: input.homeId,
          deviceId: input.deviceId,
          name: input.name,
          tokenHash: input.tokenHash,
          provisioningStatus: "PENDING",
        });
    });
  }

  async markActive(id: string): Promise<void> {
    const updated = await this.database
      .update(deviceCredentials)
      .set({
        provisioningStatus: "ACTIVE",
        provisioningError: null,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(deviceCredentials.id, id),
          eq(deviceCredentials.provisioningStatus, "PENDING"),
          isNull(deviceCredentials.revokedAt),
        ),
      )
      .returning({
        id: deviceCredentials.id,
      });

    if (updated.length === 0) {
      throw new Error(
        "Credential could not be transitioned from PENDING to ACTIVE.",
      );
    }
  }

  async markFailed(id: string, error: string): Promise<void> {
    const updated = await this.database
      .update(deviceCredentials)
      .set({
        provisioningStatus: "FAILED",
        provisioningError: error.slice(0, 2000),
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(deviceCredentials.id, id),
          eq(deviceCredentials.provisioningStatus, "PENDING"),
        ),
      )
      .returning({
        id: deviceCredentials.id,
      });

    if (updated.length === 0) {
      throw new Error(
        "Unable to mark the credential as FAILED.",
      );
    }
  }

  async keepPendingWithError(
    id: string,
    error: string,
  ): Promise<void> {
    const updated = await this.database
      .update(deviceCredentials)
      .set({
        provisioningError: error.slice(0, 2000),
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(deviceCredentials.id, id),
          eq(deviceCredentials.provisioningStatus, "PENDING"),
        ),
      )
      .returning({
        id: deviceCredentials.id,
      });

    if (updated.length === 0) {
      throw new Error(
        "Unable to update the pending credential.",
      );
    }
  }

  async markReconciliationFailed(
    id: string,
    error: string,
  ): Promise<void> {
    const updated = await this.database
      .update(deviceCredentials)
      .set({
        provisioningStatus: "FAILED",
        provisioningError: error.slice(0, 2000),
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(deviceCredentials.id, id),
          eq(deviceCredentials.provisioningStatus, "RECONCILING_PENDING"),
        ),
      )
      .returning({ id: deviceCredentials.id });

    if (updated.length === 0) {
      throw new Error("Credential is no longer claimed for pending reconciliation.");
    }
  }

  async keepReconciliationPendingWithError(
    id: string,
    error: string,
  ): Promise<void> {
    const updated = await this.database
      .update(deviceCredentials)
      .set({
        provisioningError: error.slice(0, 2000),
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(deviceCredentials.id, id),
          eq(deviceCredentials.provisioningStatus, "RECONCILING_PENDING"),
        ),
      )
      .returning({ id: deviceCredentials.id });

    if (updated.length === 0) {
      throw new Error("Pending reconciliation claim is no longer available.");
    }
  }

  async claimStaleForReconciliation(
    olderThan: Date,
    limit: number,
  ): Promise<StaleDeviceCredential[]> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
      throw new Error("Reconciliation limit must be between 1 and 500.");
    }

    return this.database.transaction(async (transaction) => {
      const candidates = await transaction
        .select({
          id: deviceCredentials.id,
          provisioningStatus: deviceCredentials.provisioningStatus,
        })
        .from(deviceCredentials)
        .where(
          and(
            inArray(deviceCredentials.provisioningStatus, [
              "PENDING",
              "REVOKING",
              "RECONCILING_PENDING",
              "RECONCILING_REVOKING",
            ]),
            lte(deviceCredentials.updatedAt, olderThan),
          ),
        )
        .orderBy(asc(deviceCredentials.updatedAt))
        .limit(limit)
        .for("update", { skipLocked: true });

      const claimed: StaleDeviceCredential[] = [];

      for (const candidate of candidates) {
        const nextStatus: StaleDeviceCredential["provisioningStatus"] =
          candidate.provisioningStatus === "PENDING" ||
          candidate.provisioningStatus === "RECONCILING_PENDING"
            ? "RECONCILING_PENDING"
            : "RECONCILING_REVOKING";

        const updated = await transaction
          .update(deviceCredentials)
          .set({
            provisioningStatus: nextStatus,
            provisioningError: null,
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(deviceCredentials.id, candidate.id),
              eq(
                deviceCredentials.provisioningStatus,
                candidate.provisioningStatus,
              ),
            ),
          )
          .returning({ id: deviceCredentials.id });

        if (updated.length > 0) {
          claimed.push({
            id: candidate.id,
            provisioningStatus: nextStatus,
          });
        }
      }

      return claimed;
    });
  }

  async beginRevocation(
    id: string,
  ): Promise<BeginCredentialRevocationResult> {
    return this.database.transaction(async (transaction) => {
      const [reference] = await transaction
        .select({
          homeId: deviceCredentials.homeId,
          deviceId: deviceCredentials.deviceId,
        })
        .from(deviceCredentials)
        .where(eq(deviceCredentials.id, id));

      if (!reference) {
        return "NOT_FOUND";
      }

      // Se bloquea primero el dispositivo para serializar
      // aprovisionamientos y revocaciones concurrentes.
      const lockedDevices = await transaction
        .select({
          id: devices.id,
        })
        .from(devices)
        .where(
          and(
            eq(devices.id, reference.deviceId),
            eq(devices.homeId, reference.homeId),
          ),
        )
        .for("update");

      if (lockedDevices.length === 0) {
        return "NOT_FOUND";
      }

      const [credential] = await transaction
        .select({
          provisioningStatus: deviceCredentials.provisioningStatus,
        })
        .from(deviceCredentials)
        .where(eq(deviceCredentials.id, id))
        .for("update");

      if (!credential) {
        return "NOT_FOUND";
      }

      if (credential.provisioningStatus === "REVOKED") {
        return "ALREADY_REVOKED";
      }

      if (credential.provisioningStatus === "REVOKING") {
        return "STARTED";
      }

      if (credential.provisioningStatus !== "ACTIVE") {
        return "NOT_REVOCABLE";
      }

      const updated = await transaction
        .update(deviceCredentials)
        .set({
          provisioningStatus: "REVOKING",
          provisioningError: null,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(deviceCredentials.id, id),
            eq(deviceCredentials.provisioningStatus, "ACTIVE"),
          ),
        )
        .returning({
          id: deviceCredentials.id,
        });

      if (updated.length === 0) {
        throw new Error(
          "Credential could not transition to REVOKING.",
        );
      }

      return "STARTED";
    });
  }

  async markRevoked(id: string): Promise<void> {
    const now = new Date();

    const updated = await this.database
      .update(deviceCredentials)
      .set({
        provisioningStatus: "REVOKED",
        provisioningError: null,
        revokedAt: now,
        updatedAt: now,
      })
      .where(
        and(
          eq(deviceCredentials.id, id),
          eq(deviceCredentials.provisioningStatus, "REVOKING"),
          isNull(deviceCredentials.revokedAt),
        ),
      )
      .returning({
        id: deviceCredentials.id,
      });

    if (updated.length === 0) {
      throw new Error(
        "Credential could not transition from REVOKING to REVOKED.",
      );
    }
  }

  async markReconciledRevoked(id: string): Promise<void> {
    const now = new Date();

    const updated = await this.database
      .update(deviceCredentials)
      .set({
        provisioningStatus: "REVOKED",
        provisioningError: null,
        revokedAt: now,
        updatedAt: now,
      })
      .where(
        and(
          eq(deviceCredentials.id, id),
          eq(deviceCredentials.provisioningStatus, "RECONCILING_REVOKING"),
          isNull(deviceCredentials.revokedAt),
        ),
      )
      .returning({ id: deviceCredentials.id });

    if (updated.length === 0) {
      throw new Error("Credential is no longer claimed for revocation reconciliation.");
    }
  }

  async keepReconciliationRevokingWithError(
    id: string,
    error: string,
  ): Promise<void> {
    const updated = await this.database
      .update(deviceCredentials)
      .set({
        provisioningError: error.slice(0, 2000),
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(deviceCredentials.id, id),
          eq(deviceCredentials.provisioningStatus, "RECONCILING_REVOKING"),
        ),
      )
      .returning({ id: deviceCredentials.id });

    if (updated.length === 0) {
      throw new Error("Revocation reconciliation claim is no longer available.");
    }
  }

  async keepRevokingWithError(
    id: string,
    error: string,
  ): Promise<void> {
    const updated = await this.database
      .update(deviceCredentials)
      .set({
        provisioningError: error.slice(0, 2000),
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(deviceCredentials.id, id),
          eq(deviceCredentials.provisioningStatus, "REVOKING"),
        ),
      )
      .returning({
        id: deviceCredentials.id,
      });

    if (updated.length === 0) {
      throw new Error(
        "Unable to preserve the REVOKING credential state.",
      );
    }
  }
}
