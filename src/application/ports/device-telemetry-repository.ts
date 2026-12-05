export interface DeviceTelemetryMeasurement {
  capabilityCode: string;
  instanceKey: string;
  value: unknown;
}

export interface PersistDeviceTelemetryInput {
  deviceId: string;
  protocolVersion: 1 | 2;
  messageId?: string;
  payloadHash?: string;
  measurements: DeviceTelemetryMeasurement[];
  measuredAt: Date;
  receivedAt: Date;
}

export interface PersistDeviceTelemetryResult {
  deviceId: string;
  homeId: string;
  measurementCount: number;
  duplicate: boolean;
}

export interface DeviceTelemetryRepository {
  persist(
    input: PersistDeviceTelemetryInput,
  ): Promise<PersistDeviceTelemetryResult>;
}
