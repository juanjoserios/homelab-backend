import {
  DeviceIdentityRejectedError,
  type CreateDeviceIdentityInput,
  type DeviceIdentityProvisioner,
} from "../../application/ports/device-identity-provisioner.js";

import {
  DynamicSecurityClient,
  DynamicSecurityCommandError,
} from "../../messaging/mqtt/dynamic-security-client.js";

const DEVICE_ROLE_NAME = "homelab_device_role";
const DEVICE_ROLE_PRIORITY = 10;

function isMissingClient(error: unknown): boolean {
  return (
    error instanceof DynamicSecurityCommandError &&
    error.message.includes("Client not found")
  );
}

export class MosquittoDeviceIdentityProvisioner
  implements DeviceIdentityProvisioner
{
  constructor(
    private readonly dynamicSecurity: DynamicSecurityClient,
  ) {}

  async create(input: CreateDeviceIdentityInput): Promise<void> {
    try {
      await this.dynamicSecurity.createClient({
        username: input.username,
        password: input.password,
        clientId: input.clientId,
        roleName: DEVICE_ROLE_NAME,
        rolePriority: DEVICE_ROLE_PRIORITY,
      });
    } catch (error) {
      if (error instanceof DynamicSecurityCommandError) {
        throw new DeviceIdentityRejectedError();
      }

      throw error;
    }
  }

  async disable(username: string): Promise<void> {
    try {
      await this.dynamicSecurity.disableClient(username);
    } catch (error) {
      // La identidad inexistente tampoco puede autenticarse.
      // Esto permite completar una revocación pendiente.
      if (isMissingClient(error)) {
        return;
      }

      throw error;
    }
  }

  async delete(username: string): Promise<void> {
    try {
      await this.dynamicSecurity.deleteClient(username);
    } catch (error) {
      if (isMissingClient(error)) {
        return;
      }

      throw error;
    }
  }
}
