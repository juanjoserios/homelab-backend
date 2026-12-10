import type {
  DeviceCommandType,
} from "./device-command-repository.js";

export interface PublishDeviceCommandInput {
  deviceId: string;
  commandId: string;
  commandType: DeviceCommandType;
  value: number | string | boolean;
}

export interface DeviceCommandPublisher {
  publish(input: PublishDeviceCommandInput): Promise<void>;
}
