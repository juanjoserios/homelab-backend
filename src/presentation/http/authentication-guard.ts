import { timingSafeEqual } from "node:crypto";

import type {
  FastifyInstance,
  FastifyReply,
  FastifyRequest,
  preHandlerHookHandler,
} from "fastify";

import { z } from "zod";

import type {
  AuthenticatedSession,
  AuthenticationService,
} from "../../application/auth/authentication-service.js";

import type {
  ActiveHomeMembership,
} from "../../application/ports/home-membership-repository.js";

import type {
  HomeAuthorizationService,
  HomePermission,
} from "../../application/homes/home-authorization-service.js";

declare module "fastify" {
  interface FastifyRequest {
    authSession: AuthenticatedSession | null;
    homeMembership: ActiveHomeMembership | null;
  }
}

export interface AuthenticationGuards {
  requireSession: preHandlerHookHandler;
  requireSessionAndCsrf: preHandlerHookHandler;

  requireHomePermission(
    permission: HomePermission,
  ): preHandlerHookHandler;
}

const homeIdSchema = z.string().uuid();

const cookieNames = (production: boolean) => ({
  session: production
    ? "__Host-homelab_session"
    : "homelab_session",

  csrf: production
    ? "__Host-homelab_csrf"
    : "homelab_csrf",
});

const secureEqual = (left: string, right: string): boolean => {
  const leftBuffer = Buffer.from(left, "utf8");
  const rightBuffer = Buffer.from(right, "utf8");

  if (leftBuffer.length !== rightBuffer.length) {
    return false;
  }

  return timingSafeEqual(leftBuffer, rightBuffer);
};

export const registerAuthenticationGuards = (
  app: FastifyInstance,
  authentication: AuthenticationService,
  authorization: HomeAuthorizationService,
  production: boolean,
): AuthenticationGuards => {
  app.decorateRequest("authSession", null);
  app.decorateRequest("homeMembership", null);

  const names = cookieNames(production);

  const authenticateRequest = async (
    request: FastifyRequest,
    reply: FastifyReply,
    requireCsrf: boolean,
  ): Promise<boolean> => {
    const sessionToken = request.cookies[names.session];

    if (!sessionToken) {
      await reply.code(401).send({
        error: "unauthenticated",
        message: "A valid session is required.",
      });

      return false;
    }

    let csrfToken: string | undefined;

    if (requireCsrf) {
      const csrfCookie = request.cookies[names.csrf];
      const csrfHeader = request.headers["x-csrf-token"];

      if (
        !csrfCookie ||
        typeof csrfHeader !== "string" ||
        !secureEqual(csrfCookie, csrfHeader)
      ) {
        await reply.code(403).send({
          error: "csrf_validation_failed",
          message: "A valid CSRF token is required.",
        });

        return false;
      }

      csrfToken = csrfCookie;
    }

    const session = await authentication.authenticate(
      sessionToken,
      csrfToken,
    );

    if (!session) {
      await reply.code(401).send({
        error: "unauthenticated",
        message: "The session is invalid or expired.",
      });

      return false;
    }

    request.authSession = session;
    return true;
  };

  const requireSession: preHandlerHookHandler = async (
    request,
    reply,
  ) => {
    await authenticateRequest(request, reply, false);
  };

  const requireSessionAndCsrf: preHandlerHookHandler = async (
    request,
    reply,
  ) => {
    await authenticateRequest(request, reply, true);
  };

  const requireHomePermission = (
    permission: HomePermission,
  ): preHandlerHookHandler => {
    return async (request, reply) => {
      request.homeMembership = null;

      if (!request.authSession) {
        return reply.code(401).send({
          error: "unauthenticated",
          message: "A valid session is required.",
        });
      }

      const params = request.params as {
        homeId?: unknown;
      };

      const parsedHomeId = homeIdSchema.safeParse(params.homeId);

      if (!parsedHomeId.success) {
        return reply.code(400).send({
          error: "invalid_home_id",
          message: "A valid home ID is required.",
        });
      }

      const result = await authorization.authorize(
        request.authSession.user.id,
        parsedHomeId.data,
        permission,
      );

      if (result.status === "NOT_MEMBER") {
        return reply.code(404).send({
          error: "home_not_found",
          message: "The requested home was not found.",
        });
      }

      if (result.status === "FORBIDDEN") {
        return reply.code(403).send({
          error: "insufficient_permissions",
          message: "The current role cannot perform this operation.",
        });
      }

      request.homeMembership = result.membership;
    };
  };

  return {
    requireSession,
    requireSessionAndCsrf,
    requireHomePermission,
  };
};
