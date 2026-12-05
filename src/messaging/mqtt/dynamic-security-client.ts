import { randomUUID } from "node:crypto";

import type { MqttClient } from "mqtt";

const REQUEST_TOPIC = "$CONTROL/dynamic-security/v1";
const RESPONSE_TOPIC = "$CONTROL/dynamic-security/v1/response";

interface DynamicSecurityResponse {
  command: string;
  correlationData: string;
  data?: unknown;
}

export class DynamicSecurityCommandError extends Error {
  constructor(command: string, message: string) {
    super(`Dynamic Security command '${command}' failed: ${message}`);
    this.name = "DynamicSecurityCommandError";
  }
}

interface PendingRequest {
  command: string;
  resolve: (response: DynamicSecurityResponse) => void;
  reject: (error: Error) => void;
  timeout: ReturnType<typeof setTimeout>;
}

interface DynamicSecurityClientOptions {
  timeoutMs?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export class DynamicSecurityClient {
  private readonly pendingRequests = new Map<string, PendingRequest>();

  private responseSubscription: Promise<void> | null = null;

  private closed = false;

  private readonly timeoutMs: number;

  constructor(
    private readonly client: MqttClient,
    options: DynamicSecurityClientOptions = {},
  ) {
    this.timeoutMs = options.timeoutMs ?? 10_000;

    this.client.on("message", this.handleMessage);
    this.client.on("close", this.handleConnectionClose);
  }

  async listClients(): Promise<DynamicSecurityResponse> {
    return this.execute("listClients", {
      verbose: false,
      count: -1,
      offset: 0,
    });
  }

  async createClient(input: {
    username: string;
    password: string;
    clientId: string;
    roleName: string;
    rolePriority?: number;
  }): Promise<DynamicSecurityResponse> {
    return this.execute("createClient", {
      username: input.username,
      password: input.password,
      clientid: input.clientId,
      roles: [
        {
          rolename: input.roleName,
          priority: input.rolePriority ?? 10,
        },
      ],
    });
  }

  async disableClient(username: string): Promise<DynamicSecurityResponse> {
    return this.execute("disableClient", { username });
  }

  async getClient(username: string): Promise<{
    username: string;
    clientId: string | null;
    disabled: boolean;
  }> {
    const response = await this.execute("getClient", { username });

    if (
      !isRecord(response.data) ||
      !isRecord(response.data.client)
    ) {
      throw new Error(
        "Dynamic Security returned an invalid getClient response.",
      );
    }

    const client = response.data.client;

    if (typeof client.username !== "string") {
      throw new Error(
        "Dynamic Security getClient response has no valid username.",
      );
    }

    return {
      username: client.username,
      clientId:
        typeof client.clientid === "string"
          ? client.clientid
          : null,
      disabled: client.disabled === true,
    };
  }

  async enableClient(username: string): Promise<DynamicSecurityResponse> {
    return this.execute("enableClient", { username });
  }

  async deleteClient(username: string): Promise<DynamicSecurityResponse> {
    return this.execute("deleteClient", { username });
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }

    this.closed = true;

    this.client.removeListener("message", this.handleMessage);
    this.client.removeListener("close", this.handleConnectionClose);

    for (const [correlationData, pending] of this.pendingRequests) {
      clearTimeout(pending.timeout);
      pending.reject(
        new Error("Dynamic Security client is shutting down."),
      );

      this.pendingRequests.delete(correlationData);
    }
  }

  private async execute(
    command: string,
    parameters: Record<string, unknown>,
  ): Promise<DynamicSecurityResponse> {
    if (this.closed) {
      throw new Error("Dynamic Security client is closed.");
    }

    await this.ensureResponseSubscription();

    const correlationData = randomUUID();

    const message = JSON.stringify({
      commands: [
        {
          ...parameters,
          command,
          correlationData,
        },
      ],
    });

    let resolveResponse!: (response: DynamicSecurityResponse) => void;
    let rejectResponse!: (error: Error) => void;

    const responsePromise = new Promise<DynamicSecurityResponse>(
      (resolve, reject) => {
        resolveResponse = resolve;
        rejectResponse = reject;
      },
    );

    const timeout = setTimeout(() => {
      this.pendingRequests.delete(correlationData);

      rejectResponse(
        new Error(
          `Dynamic Security command '${command}' timed out.`,
        ),
      );
    }, this.timeoutMs);

    this.pendingRequests.set(correlationData, {
      command,
      resolve: resolveResponse,
      reject: rejectResponse,
      timeout,
    });

    try {
      await this.client.publishAsync(
        REQUEST_TOPIC,
        message,
        {
          qos: 1,
          retain: false,
        },
      );
    } catch (error) {
      const pending = this.pendingRequests.get(correlationData);

      if (pending) {
        clearTimeout(pending.timeout);
        this.pendingRequests.delete(correlationData);
      }

      throw error instanceof Error
        ? error
        : new Error("Unable to publish Dynamic Security request.");
    }

    return responsePromise;
  }

  private async ensureResponseSubscription(): Promise<void> {
    if (this.closed) {
      throw new Error("Dynamic Security client is closed.");
    }

    if (!this.responseSubscription) {
      this.responseSubscription = this.subscribeResponseTopic().catch(
        (error: unknown) => {
          this.responseSubscription = null;
          throw error;
        },
      );
    }

    return this.responseSubscription;
  }

  private async subscribeResponseTopic(): Promise<void> {
    if (!this.client.connected) {
      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => {
          this.client.removeListener("connect", handleConnect);
          reject(
            new Error("MQTT provisioner did not connect in time."),
          );
        }, this.timeoutMs);

        const handleConnect = (): void => {
          clearTimeout(timeout);
          resolve();
        };

        this.client.once("connect", handleConnect);
      });
    }

    const grants = await this.client.subscribeAsync(
      RESPONSE_TOPIC,
      { qos: 1 },
    );

    if (grants.length === 0 || grants.some((grant) => grant.qos === 128)) {
      throw new Error(
        "Mosquitto rejected the Dynamic Security response subscription.",
      );
    }
  }

  private readonly handleConnectionClose = (): void => {
    this.responseSubscription = null;
  };

  private readonly handleMessage = (
    topic: string,
    payload: Buffer,
  ): void => {
    if (topic !== RESPONSE_TOPIC) {
      return;
    }

    let parsed: unknown;

    try {
      parsed = JSON.parse(payload.toString("utf8")) as unknown;
    } catch {
      return;
    }

    if (!isRecord(parsed) || !Array.isArray(parsed.responses)) {
      return;
    }

    for (const rawResponse of parsed.responses) {
      if (!isRecord(rawResponse)) {
        continue;
      }

      const correlationData = rawResponse.correlationData;

      if (typeof correlationData !== "string") {
        continue;
      }

      const pending = this.pendingRequests.get(correlationData);

      if (!pending) {
        continue;
      }

      this.pendingRequests.delete(correlationData);
      clearTimeout(pending.timeout);

      if (rawResponse.command !== pending.command) {
        pending.reject(
          new Error("Dynamic Security response command mismatch."),
        );
        continue;
      }

      if (typeof rawResponse.error === "string") {
        pending.reject(
          new DynamicSecurityCommandError(
            pending.command,
            rawResponse.error,
          ),
        );
        continue;
      }

      pending.resolve({
        command: pending.command,
        correlationData,
        data: rawResponse.data,
      });
    }
  };
}
