import { timingSafeEqual } from "node:crypto";

import cookie from "@fastify/cookie";
import cors from "@fastify/cors";
import rateLimit from "@fastify/rate-limit";

import type {
  FastifyInstance,
  FastifyPluginAsync,
  FastifyReply,
  preHandlerHookHandler,
} from "fastify";

import { z } from "zod";

import type {
  AuthenticationService,
} from "../../application/auth/authentication-service.js";

interface AuthRoutesOptions {
  authentication: AuthenticationService;
  frontendOrigin: string;
  production: boolean;
}

const loginBodySchema = z.object({
  email: z.string().trim().email().max(254),
  password: z.string().min(1).max(1024),
}).strict();

const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;

const authRoutes: FastifyPluginAsync<AuthRoutesOptions> = async (
  app,
  options,
) => {
  const sessionCookieName = options.production
    ? "__Host-homelab_session"
    : "homelab_session";

  const csrfCookieName = options.production
    ? "__Host-homelab_csrf"
    : "homelab_csrf";

  const cookieBaseOptions = {
    path: "/" as const,
    sameSite: "lax" as const,
    secure: options.production,
  };

  const sessionCookieOptions = {
    ...cookieBaseOptions,
    httpOnly: true,
    maxAge: SESSION_TTL_SECONDS,
  };

  const csrfCookieOptions = {
    ...cookieBaseOptions,
    httpOnly: false,
    maxAge: SESSION_TTL_SECONDS,
  };

  const clearAuthCookies = (reply: FastifyReply): void => {
    reply.clearCookie(sessionCookieName, cookieBaseOptions);
    reply.clearCookie(csrfCookieName, cookieBaseOptions);
  };

  const requireAllowedOrigin: preHandlerHookHandler = async (
    request,
    reply,
  ) => {
    const origin = request.headers.origin;

    if (!origin || origin !== options.frontendOrigin) {
      return reply.code(403).send({
        error: "forbidden_origin",
        message: "Request origin is not allowed.",
      });
    }
  };

  const constantTimeStringEqual = (
    left: string,
    right: string,
  ): boolean => {
    const leftBuffer = Buffer.from(left, "utf8");
    const rightBuffer = Buffer.from(right, "utf8");

    if (leftBuffer.length !== rightBuffer.length) {
      return false;
    }

    return timingSafeEqual(leftBuffer, rightBuffer);
  };

  app.post(
    "/login",
    {
      preHandler: requireAllowedOrigin,
      config: {
        rateLimit: {
          max: 5,
          timeWindow: 15 * 60 * 1000,
        },
      },
    },
    async (request, reply) => {
      reply.header("cache-control", "no-store");

      const parsed = loginBodySchema.safeParse(request.body);

      if (!parsed.success) {
        return reply.code(400).send({
          error: "invalid_request",
          message: "Email or password format is invalid.",
        });
      }

      const result = await options.authentication.login(parsed.data);

      if (!result) {
        return reply.code(401).send({
          error: "invalid_credentials",
          message: "Email or password is incorrect.",
        });
      }

      reply.setCookie(
        sessionCookieName,
        result.sessionToken,
        {
          ...sessionCookieOptions,
          expires: result.expiresAt,
        },
      );

      reply.setCookie(
        csrfCookieName,
        result.csrfToken,
        {
          ...csrfCookieOptions,
          expires: result.expiresAt,
        },
      );

      return reply.code(200).send({
        user: result.user,
        expiresAt: result.expiresAt,
      });
    },
  );

  app.get(
    "/session",
    async (request, reply) => {
      reply.header("cache-control", "no-store");

      const sessionToken = request.cookies[sessionCookieName];

      const session = await options.authentication.authenticate(
        sessionToken,
      );

      if (!session) {
        return reply.code(401).send({
          error: "unauthenticated",
          message: "A valid session is required.",
        });
      }

      return reply.code(200).send({
        user: session.user,
        expiresAt: session.expiresAt,
      });
    },
  );

  app.post(
    "/logout",
    {
      preHandler: requireAllowedOrigin,
    },
    async (request, reply) => {
      reply.header("cache-control", "no-store");

      const sessionToken = request.cookies[sessionCookieName];

      if (!sessionToken) {
        clearAuthCookies(reply);
        return reply.code(204).send();
      }

      const csrfCookie = request.cookies[csrfCookieName];
      const csrfHeader = request.headers["x-csrf-token"];

      if (
        !csrfCookie ||
        typeof csrfHeader !== "string" ||
        !constantTimeStringEqual(csrfCookie, csrfHeader)
      ) {
        return reply.code(403).send({
          error: "csrf_validation_failed",
          message: "A valid CSRF token is required.",
        });
      }

      const session = await options.authentication.authenticate(
        sessionToken,
        csrfCookie,
      );

      if (!session) {
        return reply.code(403).send({
          error: "invalid_session_or_csrf",
          message: "The session or CSRF token is invalid.",
        });
      }

      await options.authentication.logout(sessionToken);

      clearAuthCookies(reply);

      return reply.code(204).send();
    },
  );
};

export const registerAuthHttpPlugins = (
  app: FastifyInstance,
  options: AuthRoutesOptions,
): void => {
  app.register(cookie);

  app.register(cors, {
    origin: options.frontendOrigin,
    credentials: true,
    methods: ["GET", "POST", "OPTIONS"],
    allowedHeaders: ["content-type", "x-csrf-token"],
  });

  app.register(rateLimit, {
    global: false,
  });

  app.register(authRoutes, {
    prefix: "/api/auth",
    ...options,
  });
};
