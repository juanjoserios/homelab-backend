export type DeviceCommandType =
  | "SET_TARGET_TEMPERATURE"
  | "SET_THERMOSTAT_MODE"
  | "SET_RELAY";

export type DeviceCommandStatus =
  | "PENDING"
  | "SENT"
  | "ACKNOWLEDGED"
  | "FAILED"
  | "CANCELLED"
  | "TIMEOUT";

export interface CreatePendingDeviceCommandInput {
  commandId: string;
  homeId: string;
  deviceId: string;
  requestedByUserId: string;
  commandType: DeviceCommandType;
  capabilityCode: string;
  reportedCapabilityCode: string;
  desiredValue: number | string | boolean;
  idempotencyKey?: string;
}

export interface DeviceCommandRecord {
  id: string;
  homeId: string;
  deviceId: string;
  commandType: DeviceCommandType;
  capabilityCode: string;
  reportedCapabilityCode: string;
  desiredValue: unknown;
  status: DeviceCommandStatus;
  createdAt: string;
  sentAt: string | null;
  completedAt: string | null;
  errorCode: string | null;
  errorMessage: string | null;
}

export interface CreatePendingDeviceCommandResult {
  command: DeviceCommandRecord;
  created: boolean;
}

export interface ApplyDeviceCommandResultInput {
  commandId: string;
  deviceId: string;
  status: "ACKNOWLEDGED" | "FAILED";
  capabilityCode: string | null;
  reportedValue: unknown;
  errorCode: string | null;
  completedAt: Date;
}

export interface DeviceCommandRepository {
  createPending(
    input: CreatePendingDeviceCommandInput,
  ): Promise<CreatePendingDeviceCommandResult>;

  markSent(
    homeId: string,
    commandId: string,
    sentAt: Date,
  ): Promise<void>;

  markPublishFailed(
    homeId: string,
    commandId: string,
    errorCode: string,
    errorMessage: string,
    completedAt: Date,
  ): Promise<void>;

  findById(
    homeId: string,
    commandId: string,
  ): Promise<DeviceCommandRecord | null>;

  applyResult(
    input: ApplyDeviceCommandResultInput,
  ): Promise<boolean>;
}
