import type { FastifyBaseLogger } from "fastify";

import type {
  DeviceCredentialReconciliationService,
} from "../../application/devices/device-credential-reconciliation-service.js";

export interface DeviceCredentialReconciliationRunnerOptions {
  intervalMs: number;
}

export class DeviceCredentialReconciliationRunner {
  private interval: ReturnType<typeof setInterval> | undefined;
  private activeRun: Promise<void> | null = null;
  private stopping = false;

  constructor(
    private readonly service: DeviceCredentialReconciliationService,
    private readonly logger: FastifyBaseLogger,
    private readonly options: DeviceCredentialReconciliationRunnerOptions,
  ) {
    if (
      !Number.isInteger(options.intervalMs) ||
      options.intervalMs < 5_000
    ) {
      throw new Error(
        "Reconciliation interval must be at least 5000 milliseconds.",
      );
    }
  }

  start(): void {
    if (this.interval) {
      return;
    }

    this.stopping = false;

    this.logger.info(
      { intervalMs: this.options.intervalMs },
      "Device credential reconciliation runner started",
    );

    // Primera ejecución inmediata.
    void this.runOnce();

    this.interval = setInterval(() => {
      void this.runOnce();
    }, this.options.intervalMs);
  }

  async stop(): Promise<void> {
    this.stopping = true;

    if (this.interval) {
      clearInterval(this.interval);
      this.interval = undefined;
    }

    if (this.activeRun) {
      this.logger.info(
        "Waiting for active device credential reconciliation",
      );

      await this.activeRun;
    }

    this.logger.info("Device credential reconciliation runner stopped");
  }

  private async runOnce(): Promise<void> {
    if (this.stopping) {
      return;
    }

    if (this.activeRun) {
      this.logger.debug(
        "Reconciliation skipped because a previous run is still active",
      );
      return;
    }

    const execution = this.execute();
    this.activeRun = execution;

    try {
      await execution;
    } finally {
      if (this.activeRun === execution) {
        this.activeRun = null;
      }
    }
  }

  private async execute(): Promise<void> {
    try {
      const result = await this.service.reconcile();

      if (result.scanned === 0) {
        this.logger.debug("No stale device credentials found");
        return;
      }

      this.logger.info(
        {
          scanned: result.scanned,
          failedProvisionings: result.failedProvisionings,
          completedRevocations: result.completedRevocations,
          failures: result.failures.length,
        },
        "Device credential reconciliation completed",
      );

      for (const failure of result.failures) {
        this.logger.error(
          {
            credentialId: failure.credentialId,
            status: failure.status,
            message: failure.message,
          },
          "Device credential reconciliation failed",
        );
      }
    } catch (error) {
      // Un fallo de reconciliación no debe detener el servidor.
      this.logger.error(
        { err: error },
        "Device credential reconciliation execution failed",
      );
    }
  }
}
