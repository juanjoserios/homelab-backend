import {
  createHash,
  randomBytes,
  randomUUID,
} from "node:crypto";

import type {
  DeviceCredentialRepository,
} from "../ports/device-credential-repository.js";

import {
  DeviceIdentityRejectedError,
  type DeviceIdentityProvisioner,
} from "../ports/device-identity-provisioner.js";

export interface ProvisionDeviceInput {
  homeId: string;
  deviceId: string;
  name: string;
}

export interface ProvisionedDeviceCredential {
  credentialId: string;
  deviceId: string;
  mqttUsername: string;
  mqttPassword: string;
  mqttClientId: string;
}

export class DeviceProvisioningError extends Error {
  constructor(
    message: string,
    public readonly credentialId: string,
  ) {
    super(message);
    this.name = "DeviceProvisioningError";
  }
}

export class DeviceProvisioningService {
  constructor(
    private readonly credentialRepository: DeviceCredentialRepository,
    private readonly identityProvisioner: DeviceIdentityProvisioner,
  ) {}

  async provision(
    input: ProvisionDeviceInput,
  ): Promise<ProvisionedDeviceCredential> {
    const name = input.name.trim();

    if (name.length === 0 || name.length > 120) {
      throw new Error(
        "Credential name must contain between 1 and 120 characters.",
      );
    }

    const credentialId = randomUUID();

    const mqttPassword = randomBytes(32).toString("base64url");

    const tokenHash = createHash("sha256")
      .update(mqttPassword, "utf8")
      .digest("hex");

    await this.credentialRepository.createPending({
      id: credentialId,
      homeId: input.homeId,
      deviceId: input.deviceId,
      name,
      tokenHash,
    });

    try {
      await this.identityProvisioner.create({
        username: credentialId,
        password: mqttPassword,
        clientId: input.deviceId,
      });
    } catch (error) {
      if (error instanceof DeviceIdentityRejectedError) {
        try {
          await this.credentialRepository.markFailed(
            credentialId,
            "Mosquitto explicitly rejected the credential creation.",
          );
        } catch {
          // The row remains PENDING if PostgreSQL cannot record the failure.
        }

        throw new DeviceProvisioningError(
          "Mosquitto rejected the device credential. Check the provisioning record.",
          credentialId,
        );
      }

      try {
        await this.credentialRepository.keepPendingWithError(
          credentialId,
          "The broker provisioning outcome is uncertain. Reconciliation is required.",
        );
      } catch {
        // The original PENDING row remains available for reconciliation.
      }

      throw new DeviceProvisioningError(
        "The MQTT provisioning outcome could not be confirmed. The credential remains PENDING for reconciliation.",
        credentialId,
      );
    }

    try {
      await this.credentialRepository.markActive(credentialId);
    } catch {
      let brokerIdentityRemoved = false;

      try {
        await this.identityProvisioner.delete(credentialId);
        brokerIdentityRemoved = true;
      } catch {
        // Do not assume the broker identity was removed.
      }

      if (brokerIdentityRemoved) {
        try {
          await this.credentialRepository.markFailed(
            credentialId,
            "The broker identity was removed because PostgreSQL activation failed.",
          );
        } catch {
          // The row remains PENDING if PostgreSQL is unavailable.
        }
      } else {
        try {
          await this.credentialRepository.keepPendingWithError(
            credentialId,
            "PostgreSQL activation failed and broker cleanup could not be confirmed. Reconciliation is required.",
          );
        } catch {
          // The original PENDING row remains available for reconciliation.
        }
      }

      throw new DeviceProvisioningError(
        brokerIdentityRemoved
          ? "Broker identity removed, but PostgreSQL activation failed. Check the provisioning record."
          : "Activation failed and broker cleanup is uncertain. The credential remains PENDING for reconciliation.",
        credentialId,
      );
    }

    return {
      credentialId,
      deviceId: input.deviceId,
      mqttUsername: credentialId,
      mqttPassword,
      mqttClientId: input.deviceId,
    };
  }
}
