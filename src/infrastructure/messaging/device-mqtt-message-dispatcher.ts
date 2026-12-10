import type { MqttClient } from "mqtt";

export type DeviceMqttMessageHandler = (
  topic: string,
  payload: Buffer,
) => Promise<void>;

interface RegisteredHandler {
  id: number;
  topicFilter: string;
  handler: DeviceMqttMessageHandler;
}

function toError(error: unknown): Error {
  return error instanceof Error
    ? error
    : new Error("Unknown MQTT message processing error.");
}

function matchesTopicFilter(
  topicFilter: string,
  topic: string,
): boolean {
  const filterLevels = topicFilter.split("/");
  const topicLevels = topic.split("/");

  // MQTT wildcard subscriptions do not match system topics
  // beginning with "$" when the first filter level is a wildcard.
  if (
    topic.startsWith("$") &&
    (filterLevels[0] === "+" || filterLevels[0] === "#")
  ) {
    return false;
  }

  for (let index = 0; index < filterLevels.length; index += 1) {
    const filterLevel = filterLevels[index];
    const topicLevel = topicLevels[index];

    if (filterLevel === "#") {
      return index === filterLevels.length - 1;
    }

    if (topicLevel === undefined) {
      return false;
    }

    if (filterLevel !== "+" && filterLevel !== topicLevel) {
      return false;
    }
  }

  return filterLevels.length === topicLevels.length;
}

export class DeviceMqttMessageDispatcher {
  private readonly handlers = new Map<number, RegisteredHandler>();
  private readonly inFlight = new Set<Promise<void>>();

  private nextHandlerId = 1;
  private started = false;

  private originalHandleMessage:
    | MqttClient["handleMessage"]
    | undefined;

  constructor(
    private readonly client: MqttClient,
  ) {}

  register(
    topicFilter: string,
    handler: DeviceMqttMessageHandler,
  ): () => void {
    if (!topicFilter.trim()) {
      throw new Error("An MQTT topic filter is required.");
    }

    const id = this.nextHandlerId;

    this.nextHandlerId += 1;

    this.handlers.set(id, {
      id,
      topicFilter,
      handler,
    });

    let registered = true;

    return () => {
      if (!registered) {
        return;
      }

      registered = false;
      this.handlers.delete(id);

      if (this.handlers.size === 0) {
        void this.stop();
      }
    };
  }

  start(): void {
    if (this.started) {
      return;
    }

    if (this.handlers.size === 0) {
      throw new Error(
        "Cannot start the MQTT dispatcher without registered handlers.",
      );
    }

    this.originalHandleMessage = this.client.handleMessage;

    this.client.handleMessage = (packet, callback): void => {
      if (!this.started) {
        this.forwardToOriginalHandler(packet, callback);
        return;
      }

      const matchingHandlers = [...this.handlers.values()].filter(
        (entry) => matchesTopicFilter(
          entry.topicFilter,
          packet.topic,
        ),
      );

      if (matchingHandlers.length === 0) {
        this.forwardToOriginalHandler(packet, callback);
        return;
      }

      const processing = this.processHandlers(
        matchingHandlers,
        packet.topic,
        Buffer.from(packet.payload),
      );

      this.inFlight.add(processing);

      void processing.then(
        () => {
          this.inFlight.delete(processing);
          callback();
        },
        (error: unknown) => {
          this.inFlight.delete(processing);
          callback(toError(error));
        },
      );
    };

    this.started = true;
  }

  async stop(): Promise<void> {
    if (!this.started) {
      return;
    }

    await Promise.all(
      [...this.inFlight].map((processing) =>
        processing.catch(() => undefined),
      ),
    );

    // Another consumer may have registered while the dispatcher
    // was waiting for in-flight messages.
    if (this.handlers.size > 0) {
      return;
    }

    this.started = false;

    if (this.originalHandleMessage) {
      this.client.handleMessage = this.originalHandleMessage;
      this.originalHandleMessage = undefined;
    }
  }

  private async processHandlers(
    handlers: RegisteredHandler[],
    topic: string,
    payload: Buffer,
  ): Promise<void> {
    const results = await Promise.allSettled(
      handlers.map((entry) =>
        entry.handler(topic, Buffer.from(payload)),
      ),
    );

    const failure = results.find(
      (result) => result.status === "rejected",
    );

    if (failure?.status === "rejected") {
      throw toError(failure.reason);
    }
  }

  private forwardToOriginalHandler(
    packet: Parameters<MqttClient["handleMessage"]>[0],
    callback: Parameters<MqttClient["handleMessage"]>[1],
  ): void {
    if (this.originalHandleMessage) {
      this.originalHandleMessage.call(
        this.client,
        packet,
        callback,
      );
      return;
    }

    callback();
  }
}
