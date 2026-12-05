import type {
  HomeDeviceRecord,
  HomeMeasurementFilters,
  HomeMeasurementRecord,
  HomeReadRepository,
  HomeSpaceRecord,
} from "../ports/home-read-repository.js";

export class HomeReadService {
  constructor(
    private readonly repository: HomeReadRepository,
  ) {}

  async listSpaces(
    homeId: string,
  ): Promise<HomeSpaceRecord[]> {
    return this.repository.listSpaces(homeId);
  }

  async listDevices(
    homeId: string,
  ): Promise<HomeDeviceRecord[]> {
    return this.repository.listDevices(homeId);
  }

  async listMeasurements(
    homeId: string,
    filters: HomeMeasurementFilters,
  ): Promise<HomeMeasurementRecord[]> {
    return this.repository.listMeasurements(homeId, filters);
  }
}
