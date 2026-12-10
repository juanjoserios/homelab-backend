import type {
  FastifyInstance,
  FastifyPluginAsync,
  preHandlerHookHandler,
} from "fastify";

import { z } from "zod";

import {
  DeviceCommandError,
} from "../../application/devices/device-command-errors.js";

import {
  DeviceCommandService,
} from "../../application/devices/device-command-service.js";

const uuidSchema = z.string().uuid();

const commandParamsSchema = z.object({
  homeId: uuidSchema,
  deviceId: uuidSchema,
}).strict();

const commandStatusParamsSchema = z.object({
  homeId: uuidSchema,
  commandId: uuidSchema,
}).strict();

const commandBodySchema = z.discriminatedUnion("commandType", [
  z.object({
    commandType: z.literal("SET_TARGET_TEMPERATURE"),
    value: z.number().finite().min(-39).max(124),
  }).strict(),

  z.object({
    commandType: z.literal("SET_THERMOSTAT_MODE"),
    value: z.enum(["AUTO", "MANUAL"]),
  }).strict(),

  z.object({
    commandType: z.literal("SET_RELAY"),
    value: z.boolean(),
  }).strict(),
]);

interface DeviceCommandRoutesOptions {
  service: DeviceCommandService;
  requireSession: preHandlerHookHandler;
  requireSessionAndCsrf: preHandlerHookHandler;
  requireControlDevices: preHandlerHookHandler;
  requireViewHome: preHandlerHookHandler;
}

const commandErrorResponse = (
  error: DeviceCommandError,
): {
  statusCode: number;
  body: {
    error: string;
    message: string;
  };
} => {
  switch (error.code) {
    case "INVALID_COMMAND":
      return {
        statusCode: 400,
        body: {
          error: error.code.toLowerCase(),
          message: error.message,
        },
      };

    case "DEVICE_NOT_FOUND":
      return {
        statusCode: 404,
        body: {
          error: "device_not_found",
          message: error.message,
        },
      };

    case "DEVICE_OFFLINE":
    case "CAPABILITY_NOT_FOUND":
    case "INVALID_OPERATING_MODE":
    case "COMMAND_IN_PROGRESS":
    case "IDEMPOTENCY_CONFLICT":
      return {
        statusCode: 409,
        body: {
          error: error.code.toLowerCase(),
          message: error.message,
        },
      };
  }
};

const deviceCommandRoutes: FastifyPluginAsync<
  DeviceCommandRoutesOptions
> = async (app, options) => {
  app.post(
    "/homes/:homeId/devices/:deviceId/commands",
    {
      preHandler: [
        options.requireSessionAndCsrf,
        options.requireControlDevices,
      ],
    },
    async (request, reply) => {
      reply.header("cache-control", "private, no-store");

      const params = commandParamsSchema.safeParse(request.params);

      if (!params.success) {
        return reply.code(400).send({
          error: "invalid_command_params",
          message: "Valid home and device UUIDs are required.",
        });
      }

      const body = commandBodySchema.safeParse(request.body);

      if (!body.success) {
        return reply.code(400).send({
          error: "invalid_command_body",
          message: "The command type or value is invalid.",
          issues: body.error.issues.map((issue) => ({
            path: issue.path.join("."),
            code: issue.code,
          })),
        });
      }

      if (!request.authSession) {
        return reply.code(401).send({
          error: "unauthenticated",
          message: "A valid session is required.",
        });
      }

      const idempotencyHeader =
        request.headers["idempotency-key"];

      if (
        Array.isArray(idempotencyHeader) ||
        (
          idempotencyHeader !== undefined &&
          (
            typeof idempotencyHeader !== "string" ||
            idempotencyHeader.trim().length === 0 ||
            idempotencyHeader.length > 120
          )
        )
      ) {
        return reply.code(400).send({
          error: "invalid_idempotency_key",
          message: "The Idempotency-Key header is invalid.",
        });
      }

      try {
        const command = await options.service.request({
          homeId: params.data.homeId,
          deviceId: params.data.deviceId,
          requestedByUserId: request.authSession.user.id,
          commandType: body.data.commandType,
          value: body.data.value,
          idempotencyKey: idempotencyHeader,
        });

        const accepted =
          command.status === "PENDING" ||
          command.status === "SENT";

        return reply
          .code(accepted ? 202 : 200)
          .send({
            command,
          });
      } catch (error) {
        if (error instanceof DeviceCommandError) {
          const response = commandErrorResponse(error);

          return reply
            .code(response.statusCode)
            .send(response.body);
        }

        throw error;
      }
    },
  );

  app.get(
    "/homes/:homeId/commands/:commandId",
    {
      preHandler: [
        options.requireSession,
        options.requireViewHome,
      ],
    },
    async (request, reply) => {
      reply.header("cache-control", "private, no-store");

      const params = commandStatusParamsSchema.safeParse(
        request.params,
      );

      if (!params.success) {
        return reply.code(400).send({
          error: "invalid_command_params",
          message: "Valid home and command UUIDs are required.",
        });
      }

      const command = await options.service.find(
        params.data.homeId,
        params.data.commandId,
      );

      if (!command) {
        return reply.code(404).send({
          error: "command_not_found",
          message: "The requested command was not found.",
        });
      }

      return reply.code(200).send({
        command,
      });
    },
  );
};

export const registerDeviceCommandHttpRoutes = (
  app: FastifyInstance,
  options: DeviceCommandRoutesOptions,
): void => {
  app.register(deviceCommandRoutes, {
    prefix: "/api",
    ...options,
  });
};
