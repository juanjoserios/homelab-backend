export interface CreatePendingDeviceCredentialInput {
  id: string;
  homeId: string;
  deviceId: string;
  name: string;
  tokenHash: string;
}

export type BeginCredentialRevocationResult =
  | "STARTED"
  | "ALREADY_REVOKED"
  | "NOT_FOUND"
  | "NOT_REVOCABLE";

export interface StaleDeviceCredential {
  id: string;
  provisioningStatus:
    | "RECONCILING_PENDING"
    | "RECONCILING_REVOKING";
}

export interface DeviceCredentialRepository {
  createPending(input: CreatePendingDeviceCredentialInput): Promise<void>;

  markActive(id: string): Promise<void>;
  markFailed(id: string, error: string): Promise<void>;
  keepPendingWithError(id: string, error: string): Promise<void>;

  beginRevocation(
    id: string,
  ): Promise<BeginCredentialRevocationResult>;

  markRevoked(id: string): Promise<void>;
  keepRevokingWithError(id: string, error: string): Promise<void>;

  claimStaleForReconciliation(
    olderThan: Date,
    limit: number,
  ): Promise<StaleDeviceCredential[]>;

  markReconciliationFailed(id: string, error: string): Promise<void>;

  keepReconciliationPendingWithError(
    id: string,
    error: string,
  ): Promise<void>;

  markReconciledRevoked(id: string): Promise<void>;

  keepReconciliationRevokingWithError(
    id: string,
    error: string,
  ): Promise<void>;
}
