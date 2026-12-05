export type HomeCapabilityDataType =
  | "NUMBER"
  | "BOOLEAN"
  | "STRING"
  | "JSON";

export type HomeDeviceStatus =
  | "ONLINE"
  | "OFFLINE"
  | "UNAVAILABLE";

export type HomeMeasurementSource =
  | "SIMULATED"
  | "PHYSICAL";

export type HomeMeasurementQuality =
  | "VALID"
  | "SUSPECT"
  | "INVALID";

export interface HomeSpaceRecord {
  id: string;
  homeId: string;
  name: string;
  description: string | null;
}

export interface HomeCapabilityState {
  desiredValue: unknown;
  reportedValue: unknown;
  reportedAt: string | null;
  updatedAt: string;
}

export interface HomeDeviceCapabilityRecord {
  id: string;
  code: string;
  name: string;
  dataType: HomeCapabilityDataType;
  unit: string | null;
  isControllable: boolean;
  instanceKey: string;
  config: Record<string, unknown>;
  state: HomeCapabilityState | null;
}

export interface HomeDeviceRecord {
  id: string;
  homeId: string;
  spaceId: string | null;
  spaceName: string | null;
  deviceKey: string;
  name: string;
  manufacturer: string | null;
  model: string | null;
  firmwareVersion: string | null;
  protocolVersion: string | null;
  status: HomeDeviceStatus;
  lastSeenAt: string | null;
  capabilities: HomeDeviceCapabilityRecord[];
}

export interface HomeMeasurementFilters {
  limit: number;
  from?: Date;
  to?: Date;
}

export interface HomeMeasurementRecord {
  id: string;
  homeId: string;
  deviceId: string;
  deviceName: string;
  capabilityId: string;
  capabilityCode: string;
  capabilityName: string;
  instanceKey: string;
  spaceIdAtMeasurement: string | null;
  value: unknown;
  unit: string | null;
  measuredAt: string;
  receivedAt: string;
  source: HomeMeasurementSource;
  quality: HomeMeasurementQuality;
}

export interface HomeReadRepository {
  listSpaces(homeId: string): Promise<HomeSpaceRecord[]>;

  listDevices(homeId: string): Promise<HomeDeviceRecord[]>;

  listMeasurements(
    homeId: string,
    filters: HomeMeasurementFilters,
  ): Promise<HomeMeasurementRecord[]>;
}
