export type DeviceCommandErrorCode =
  | "INVALID_COMMAND"
  | "DEVICE_NOT_FOUND"
  | "DEVICE_OFFLINE"
  | "CAPABILITY_NOT_FOUND"
  | "INVALID_OPERATING_MODE"
  | "COMMAND_IN_PROGRESS"
  | "IDEMPOTENCY_CONFLICT";

export class DeviceCommandError extends Error {
  constructor(
    message: string,
    public readonly code: DeviceCommandErrorCode,
  ) {
    super(message);
    this.name = "DeviceCommandError";
  }
}
