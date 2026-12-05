export interface CreateDeviceIdentityInput {
  username: string;
  password: string;
  clientId: string;
}

export interface DeviceIdentityProvisioner {
  create(input: CreateDeviceIdentityInput): Promise<void>;

  disable(username: string): Promise<void>;

  delete(username: string): Promise<void>;
}

export class DeviceIdentityRejectedError extends Error {
  constructor() {
    super("The MQTT broker explicitly rejected device provisioning.");
    this.name = "DeviceIdentityRejectedError";
  }
}
