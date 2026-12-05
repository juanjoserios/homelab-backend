import {
  and,
  asc,
  desc,
  eq,
  gte,
  isNull,
  lte,
} from "drizzle-orm";

import { db } from "../../database/client.js";

import {
  homes,
} from "../../database/schema/homes.js";

import {
  spaces,
} from "../../database/schema/spaces.js";

import {
  devices,
} from "../../database/schema/devices.js";

import {
  capabilityTypes,
  deviceCapabilities,
  deviceCapabilityStates,
} from "../../database/schema/capabilities.js";

import {
  measurements,
} from "../../database/schema/measurements.js";

import type {
  HomeCapabilityDataType,
  HomeDeviceCapabilityRecord,
  HomeDeviceRecord,
  HomeDeviceStatus,
  HomeMeasurementFilters,
  HomeMeasurementQuality,
  HomeMeasurementRecord,
  HomeMeasurementSource,
  HomeReadRepository,
  HomeSpaceRecord,
} from "../../application/ports/home-read-repository.js";

const parseCapabilityDataType = (
  value: string,
): HomeCapabilityDataType => {
  switch (value) {
    case "NUMBER":
    case "BOOLEAN":
    case "STRING":
    case "JSON":
      return value;

    default:
      throw new Error(
        `Unsupported capability data type: ${value}`,
      );
  }
};

const parseDeviceStatus = (
  value: string,
): HomeDeviceStatus => {
  switch (value) {
    case "ONLINE":
    case "OFFLINE":
    case "UNAVAILABLE":
      return value;

    default:
      throw new Error(
        `Unsupported device status: ${value}`,
      );
  }
};

const parseMeasurementSource = (
  value: string,
): HomeMeasurementSource => {
  switch (value) {
    case "SIMULATED":
    case "PHYSICAL":
      return value;

    default:
      throw new Error(
        `Unsupported measurement source: ${value}`,
      );
  }
};

const parseMeasurementQuality = (
  value: string,
): HomeMeasurementQuality => {
  switch (value) {
    case "VALID":
    case "SUSPECT":
    case "INVALID":
      return value;

    default:
      throw new Error(
        `Unsupported measurement quality: ${value}`,
      );
  }
};

export class PostgresHomeReadRepository
  implements HomeReadRepository
{
  constructor(
    private readonly database: typeof db = db,
  ) {}

  async listSpaces(
    homeId: string,
  ): Promise<HomeSpaceRecord[]> {
    const rows = await this.database
      .select({
        id: spaces.id,
        homeId: spaces.homeId,
        name: spaces.name,
        description: spaces.description,
      })
      .from(spaces)
      .innerJoin(
        homes,
        eq(spaces.homeId, homes.id),
      )
      .where(
        and(
          eq(spaces.homeId, homeId),
          isNull(spaces.deletedAt),
          isNull(homes.deletedAt),
        ),
      )
      .orderBy(asc(spaces.name));

    return rows;
  }

  async listDevices(
    homeId: string,
  ): Promise<HomeDeviceRecord[]> {
    const rows = await this.database
      .select({
        deviceId: devices.id,
        homeId: devices.homeId,
        deviceKey: devices.deviceKey,
        name: devices.name,
        manufacturer: devices.manufacturer,
        model: devices.model,
        firmwareVersion: devices.firmwareVersion,
        protocolVersion: devices.protocolVersion,
        status: devices.status,
        lastSeenAt: devices.lastSeenAt,

        spaceId: spaces.id,
        spaceName: spaces.name,

        capabilityId: deviceCapabilities.id,
        capabilityCode: capabilityTypes.code,
        capabilityName: capabilityTypes.name,
        capabilityDataType: capabilityTypes.dataType,
        capabilityUnit: capabilityTypes.unit,
        capabilityIsControllable: capabilityTypes.isControllable,
        capabilityInstanceKey: deviceCapabilities.instanceKey,
        capabilityConfig: deviceCapabilities.config,

        stateCapabilityId: deviceCapabilityStates.capabilityId,
        desiredValue: deviceCapabilityStates.desiredValue,
        reportedValue: deviceCapabilityStates.reportedValue,
        reportedAt: deviceCapabilityStates.reportedAt,
        stateUpdatedAt: deviceCapabilityStates.updatedAt,
      })
      .from(devices)
      .innerJoin(
        homes,
        eq(devices.homeId, homes.id),
      )
      .leftJoin(
        spaces,
        and(
          eq(spaces.id, devices.currentSpaceId),
          eq(spaces.homeId, devices.homeId),
          isNull(spaces.deletedAt),
        ),
      )
      .leftJoin(
        deviceCapabilities,
        and(
          eq(deviceCapabilities.homeId, devices.homeId),
          eq(deviceCapabilities.deviceId, devices.id),
          eq(deviceCapabilities.enabled, true),
          isNull(deviceCapabilities.deletedAt),
        ),
      )
      .leftJoin(
        capabilityTypes,
        eq(
          capabilityTypes.code,
          deviceCapabilities.capabilityTypeCode,
        ),
      )
      .leftJoin(
        deviceCapabilityStates,
        and(
          eq(
            deviceCapabilityStates.capabilityId,
            deviceCapabilities.id,
          ),
          eq(
            deviceCapabilityStates.homeId,
            devices.homeId,
          ),
        ),
      )
      .where(
        and(
          eq(devices.homeId, homeId),
          isNull(devices.deletedAt),
          isNull(homes.deletedAt),
        ),
      )
      .orderBy(
        asc(devices.name),
        asc(capabilityTypes.code),
        asc(deviceCapabilities.instanceKey),
      );

    const deviceMap = new Map<string, HomeDeviceRecord>();

    for (const row of rows) {
      let device = deviceMap.get(row.deviceId);

      if (!device) {
        device = {
          id: row.deviceId,
          homeId: row.homeId,
          spaceId: row.spaceId,
          spaceName: row.spaceName,
          deviceKey: row.deviceKey,
          name: row.name,
          manufacturer: row.manufacturer,
          model: row.model,
          firmwareVersion: row.firmwareVersion,
          protocolVersion: row.protocolVersion,
          status: parseDeviceStatus(row.status),
          lastSeenAt: row.lastSeenAt?.toISOString() ?? null,
          capabilities: [],
        };

        deviceMap.set(device.id, device);
      }

      if (
        row.capabilityId === null ||
        row.capabilityCode === null ||
        row.capabilityName === null ||
        row.capabilityDataType === null ||
        row.capabilityInstanceKey === null
      ) {
        continue;
      }

      let state = null;

      if (row.stateCapabilityId !== null) {
        state = {
          desiredValue: row.desiredValue,
          reportedValue: row.reportedValue,
          reportedAt: row.reportedAt?.toISOString() ?? null,
          updatedAt: row.stateUpdatedAt!.toISOString(),
        };
      }

      const capability: HomeDeviceCapabilityRecord = {
        id: row.capabilityId,
        code: row.capabilityCode,
        name: row.capabilityName,
        dataType: parseCapabilityDataType(
          row.capabilityDataType,
        ),
        unit: row.capabilityUnit,
        isControllable: row.capabilityIsControllable ?? false,
        instanceKey: row.capabilityInstanceKey,
        config: row.capabilityConfig ?? {},
        state,
      };

      device.capabilities.push(capability);
    }

    return [...deviceMap.values()];
  }

  async listMeasurements(
    homeId: string,
    filters: HomeMeasurementFilters,
  ): Promise<HomeMeasurementRecord[]> {
    const conditions = [
      eq(measurements.homeId, homeId),
    ];

    if (filters.from) {
      conditions.push(
        gte(measurements.measuredAt, filters.from),
      );
    }

    if (filters.to) {
      conditions.push(
        lte(measurements.measuredAt, filters.to),
      );
    }

    const rows = await this.database
      .select({
        id: measurements.id,
        homeId: measurements.homeId,
        spaceIdAtMeasurement: measurements.spaceIdAtMeasurement,

        valueNumeric: measurements.valueNumeric,
        valueBoolean: measurements.valueBoolean,
        valueText: measurements.valueText,
        valueJson: measurements.valueJson,

        measuredAt: measurements.measuredAt,
        receivedAt: measurements.receivedAt,
        source: measurements.source,
        quality: measurements.quality,

        deviceId: devices.id,
        deviceName: devices.name,

        capabilityId: deviceCapabilities.id,
        capabilityCode: capabilityTypes.code,
        capabilityName: capabilityTypes.name,
        capabilityInstanceKey: deviceCapabilities.instanceKey,
        capabilityUnit: capabilityTypes.unit,
      })
      .from(measurements)
      .innerJoin(
        deviceCapabilities,
        and(
          eq(
            deviceCapabilities.id,
            measurements.capabilityId,
          ),
          eq(
            deviceCapabilities.homeId,
            measurements.homeId,
          ),
        ),
      )
      .innerJoin(
        devices,
        and(
          eq(devices.id, deviceCapabilities.deviceId),
          eq(devices.homeId, measurements.homeId),
        ),
      )
      .innerJoin(
        capabilityTypes,
        eq(
          capabilityTypes.code,
          deviceCapabilities.capabilityTypeCode,
        ),
      )
      .where(and(...conditions))
      .orderBy(
        desc(measurements.measuredAt),
        desc(measurements.id),
      )
      .limit(filters.limit);

    return rows.map((row) => {
      let value: unknown;

      if (row.valueNumeric !== null) {
        value = Number(row.valueNumeric);

        if (!Number.isFinite(value)) {
          throw new Error(
            `Invalid numeric measurement value: ${row.id}`,
          );
        }
      } else if (row.valueBoolean !== null) {
        value = row.valueBoolean;
      } else if (row.valueText !== null) {
        value = row.valueText;
      } else {
        value = row.valueJson;
      }

      return {
        id: String(row.id),
        homeId: row.homeId,
        deviceId: row.deviceId,
        deviceName: row.deviceName,
        capabilityId: row.capabilityId,
        capabilityCode: row.capabilityCode,
        capabilityName: row.capabilityName,
        instanceKey: row.capabilityInstanceKey,
        spaceIdAtMeasurement: row.spaceIdAtMeasurement,
        value,
        unit: row.capabilityUnit,
        measuredAt: row.measuredAt.toISOString(),
        receivedAt: row.receivedAt.toISOString(),
        source: parseMeasurementSource(row.source),
        quality: parseMeasurementQuality(row.quality),
      };
    });
  }
}
