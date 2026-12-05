import type {
  FastifyInstance,
  FastifyPluginAsync,
  preHandlerHookHandler,
} from "fastify";

import { z } from "zod";

import type {
  HomeReadService,
} from "../../application/homes/home-read-service.js";

interface HomeReadRoutesOptions {
  service: HomeReadService;
  requireSession: preHandlerHookHandler;
  requireViewHome: preHandlerHookHandler;
}

const homeParamsSchema = z.object({
  homeId: z.string().uuid(),
}).strict();

const offsetDateTimeSchema = z.string().refine(
  (value) => (
    Number.isFinite(Date.parse(value)) &&
    /(?:Z|[+-]\d{2}:\d{2})$/i.test(value)
  ),
  "A valid date-time with timezone is required.",
);

const measurementQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(500).default(100),
  from: offsetDateTimeSchema.optional(),
  to: offsetDateTimeSchema.optional(),
}).strict();

const homeReadRoutes: FastifyPluginAsync<HomeReadRoutesOptions> = async (
  app,
  options,
) => {
  const protectedReadRoute = {
    preHandler: [
      options.requireSession,
      options.requireViewHome,
    ],
  };

  app.get(
    "/homes/:homeId/spaces",
    protectedReadRoute,
    async (request, reply) => {
      reply.header("cache-control", "private, no-store");

      const params = homeParamsSchema.safeParse(request.params);

      if (!params.success) {
        return reply.code(400).send({
          error: "invalid_home_id",
          message: "A valid home ID is required.",
        });
      }

      const spaces = await options.service.listSpaces(
        params.data.homeId,
      );

      return reply.code(200).send({
        spaces,
      });
    },
  );

  app.get(
    "/homes/:homeId/devices",
    protectedReadRoute,
    async (request, reply) => {
      reply.header("cache-control", "private, no-store");

      const params = homeParamsSchema.safeParse(request.params);

      if (!params.success) {
        return reply.code(400).send({
          error: "invalid_home_id",
          message: "A valid home ID is required.",
        });
      }

      const devices = await options.service.listDevices(
        params.data.homeId,
      );

      return reply.code(200).send({
        devices,
      });
    },
  );

  app.get(
    "/homes/:homeId/measurements",
    protectedReadRoute,
    async (request, reply) => {
      reply.header("cache-control", "private, no-store");

      const params = homeParamsSchema.safeParse(request.params);

      if (!params.success) {
        return reply.code(400).send({
          error: "invalid_home_id",
          message: "A valid home ID is required.",
        });
      }

      const query = measurementQuerySchema.safeParse(
        request.query,
      );

      if (!query.success) {
        return reply.code(400).send({
          error: "invalid_measurement_query",
          message: "The measurement query parameters are invalid.",
        });
      }

      const from = query.data.from
        ? new Date(query.data.from)
        : undefined;

      const to = query.data.to
        ? new Date(query.data.to)
        : undefined;

      if (
        from &&
        to &&
        from.getTime() > to.getTime()
      ) {
        return reply.code(400).send({
          error: "invalid_measurement_range",
          message: "The from parameter must not be later than to.",
        });
      }

      const measurements = await options.service.listMeasurements(
        params.data.homeId,
        {
          limit: query.data.limit,
          from,
          to,
        },
      );

      return reply.code(200).send({
        measurements,
        pagination: {
          limit: query.data.limit,
          returned: measurements.length,
        },
      });
    },
  );
};

export const registerHomeReadRoutes = (
  app: FastifyInstance,
  options: HomeReadRoutesOptions,
): void => {
  app.register(homeReadRoutes, {
    prefix: "/api",
    ...options,
  });
};
