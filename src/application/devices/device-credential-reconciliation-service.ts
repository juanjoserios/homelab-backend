import type {
  DeviceCredentialRepository,
  StaleDeviceCredential,
} from "../ports/device-credential-repository.js";

import type {
  DeviceIdentityProvisioner,
} from "../ports/device-identity-provisioner.js";

export interface DeviceCredentialReconciliationOptions {
  staleAfterMs?: number;
  batchSize?: number;
}

export interface ReconciliationFailure {
  credentialId: string;
  status: "RECONCILING_PENDING" | "RECONCILING_REVOKING";
  message: string;
}

export interface DeviceCredentialReconciliationResult {
  scanned: number;
  claimedCredentialIds: string[];
  failedProvisionings: number;
  completedRevocations: number;
  failures: ReconciliationFailure[];
}

const DEFAULT_STALE_AFTER_MS = 5 * 60 * 1000;
const DEFAULT_BATCH_SIZE = 100;

export class DeviceCredentialReconciliationService {
  private readonly staleAfterMs: number;
  private readonly batchSize: number;

  constructor(
    private readonly credentialRepository: DeviceCredentialRepository,
    private readonly identityProvisioner: DeviceIdentityProvisioner,
    options: DeviceCredentialReconciliationOptions = {},
  ) {
    this.staleAfterMs = options.staleAfterMs ?? DEFAULT_STALE_AFTER_MS;
    this.batchSize = options.batchSize ?? DEFAULT_BATCH_SIZE;

    if (!Number.isInteger(this.staleAfterMs) || this.staleAfterMs < 30_000) {
      throw new Error("Reconciliation staleAfterMs must be at least 30000.");
    }

    if (!Number.isInteger(this.batchSize) || this.batchSize < 1 || this.batchSize > 500) {
      throw new Error("Reconciliation batchSize must be between 1 and 500.");
    }
  }

  async reconcile(): Promise<DeviceCredentialReconciliationResult> {
    const cutoff = new Date(Date.now() - this.staleAfterMs);

    // La selección y reclamación se ejecutan en una sola transacción.
    // SKIP LOCKED evita que dos workers reclamen las mismas filas.
    const candidates =
      await this.credentialRepository.claimStaleForReconciliation(
        cutoff,
        this.batchSize,
      );

    const result: DeviceCredentialReconciliationResult = {
      scanned: candidates.length,
      claimedCredentialIds: candidates.map((candidate) => candidate.id),
      failedProvisionings: 0,
      completedRevocations: 0,
      failures: [],
    };

    for (const candidate of candidates) {
      await this.reconcileCredential(candidate, result);
    }

    return result;
  }

  private async reconcileCredential(
    candidate: StaleDeviceCredential,
    result: DeviceCredentialReconciliationResult,
  ): Promise<void> {
    if (candidate.provisioningStatus === "RECONCILING_PENDING") {
      await this.reconcilePending(candidate, result);
      return;
    }

    await this.reconcileRevoking(candidate, result);
  }

  private async reconcilePending(
    candidate: StaleDeviceCredential,
    result: DeviceCredentialReconciliationResult,
  ): Promise<void> {
    try {
      // El token original no puede recuperarse.
      // Eliminamos cualquier identidad MQTT que haya quedado creada.
      await this.identityProvisioner.delete(candidate.id);

      await this.credentialRepository.markReconciliationFailed(
        candidate.id,
        "Stale PENDING credential reconciled. Any MQTT identity was removed; the original token cannot be recovered.",
      );

      result.failedProvisionings += 1;
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Unknown reconciliation error.";

      try {
        await this.credentialRepository.keepReconciliationPendingWithError(
          candidate.id,
          `Reconciliation failed: ${message}`,
        );
      } catch {
        // Se conserva el estado reclamado para inspección y recuperación.
      }

      result.failures.push({
        credentialId: candidate.id,
        status: "RECONCILING_PENDING",
        message,
      });
    }
  }

  private async reconcileRevoking(
    candidate: StaleDeviceCredential,
    result: DeviceCredentialReconciliationResult,
  ): Promise<void> {
    try {
      // Deshabilitar es idempotente. Una identidad inexistente
      // tampoco puede volver a autenticarse.
      await this.identityProvisioner.disable(candidate.id);

      await this.credentialRepository.markReconciledRevoked(candidate.id);

      result.completedRevocations += 1;
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Unknown reconciliation error.";

      try {
        await this.credentialRepository.keepReconciliationRevokingWithError(
          candidate.id,
          `Reconciliation failed: ${message}`,
        );
      } catch {
        // Se conserva el estado reclamado para otro intento.
      }

      result.failures.push({
        credentialId: candidate.id,
        status: "RECONCILING_REVOKING",
        message,
      });
    }
  }
}
