import type {
  DeviceCredentialRepository,
} from "../ports/device-credential-repository.js";

import type {
  DeviceIdentityProvisioner,
} from "../ports/device-identity-provisioner.js";

export class DeviceCredentialRevocationError extends Error {
  constructor(
    message: string,
    public readonly credentialId: string,
  ) {
    super(message);
    this.name = "DeviceCredentialRevocationError";
  }
}

export interface RevokedDeviceCredential {
  credentialId: string;
  status: "REVOKED";
  alreadyRevoked: boolean;
}

export class DeviceCredentialRevocationService {
  constructor(
    private readonly credentialRepository: DeviceCredentialRepository,
    private readonly identityProvisioner: DeviceIdentityProvisioner,
  ) {}

  async revoke(
    credentialId: string,
  ): Promise<RevokedDeviceCredential> {
    const start = await this.credentialRepository.beginRevocation(
      credentialId,
    );

    if (start === "NOT_FOUND") {
      throw new DeviceCredentialRevocationError(
        "Credential does not exist.",
        credentialId,
      );
    }

    if (start === "NOT_REVOCABLE") {
      throw new DeviceCredentialRevocationError(
        "Only ACTIVE credentials can be revoked.",
        credentialId,
      );
    }

    if (start === "ALREADY_REVOKED") {
      return {
        credentialId,
        status: "REVOKED",
        alreadyRevoked: true,
      };
    }

    // Si el proceso anterior quedó en REVOKING, se reintenta
    // la operación en Mosquitto. La operación es idempotente.
    try {
      await this.identityProvisioner.disable(credentialId);
    } catch {
      try {
        await this.credentialRepository.keepRevokingWithError(
          credentialId,
          "Mosquitto did not confirm credential disablement. Retry or reconciliation is required.",
        );
      } catch {
        // La fila conserva REVOKING si PostgreSQL no responde.
      }

      throw new DeviceCredentialRevocationError(
        "Mosquitto disablement could not be confirmed. The credential remains REVOKING.",
        credentialId,
      );
    }

    try {
      await this.credentialRepository.markRevoked(credentialId);
    } catch {
      try {
        await this.credentialRepository.keepRevokingWithError(
          credentialId,
          "Mosquitto disabled the identity, but PostgreSQL could not confirm REVOKED. Reconciliation is required.",
        );
      } catch {
        // Se mantiene el estado REVOKING para recuperación posterior.
      }

      throw new DeviceCredentialRevocationError(
        "The MQTT identity was disabled, but PostgreSQL could not confirm REVOKED. The credential remains REVOKING.",
        credentialId,
      );
    }

    return {
      credentialId,
      status: "REVOKED",
      alreadyRevoked: false,
    };
  }
}
