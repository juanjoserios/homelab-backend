import type {
  FastifyInstance,
  FastifyPluginAsync,
  preHandlerHookHandler,
} from "fastify";

import type {
  HomeAuthorizationService,
} from "../../application/homes/home-authorization-service.js";

interface HomeRoutesOptions {
  authorization: HomeAuthorizationService;
  requireSession: preHandlerHookHandler;
}

const homeRoutes: FastifyPluginAsync<HomeRoutesOptions> = async (
  app,
  options,
) => {
  app.get(
    "/homes",
    {
      preHandler: options.requireSession,
    },
    async (request, reply) => {
      reply.header("cache-control", "private, no-store");

      const session = request.authSession;

      if (!session) {
        return reply.code(401).send({
          error: "unauthenticated",
          message: "A valid session is required.",
        });
      }

      const homes = await options.authorization.listHomesForUser(
        session.user.id,
      );

      return reply.code(200).send({
        homes,
      });
    },
  );
};

export const registerHomeHttpRoutes = (
  app: FastifyInstance,
  options: HomeRoutesOptions,
): void => {
  app.register(homeRoutes, {
    prefix: "/api",
    ...options,
  });
};
