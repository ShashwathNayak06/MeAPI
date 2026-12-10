/**
 * Application composition.
 *
 * createApp() builds the Hono app but does NOT listen. That separation is what
 * makes the integration tests real: they exercise the same middleware stack,
 * error handler and routes via app.request(), with no port and no server
 * lifecycle to manage.
 */
import { swaggerUI } from "@hono/swagger-ui";
import { OpenAPIHono } from "@hono/zod-openapi";
import { authenticate } from "./http/middleware/auth.ts";
import { createErrorHandler, notFoundHandler } from "./http/middleware/error.ts";
import { accessLog, requestId } from "./http/middleware/observability.ts";
import { FixedWindowRateLimiter, rateLimit } from "./http/middleware/rate-limit.ts";
import { activityRoutes } from "./http/routes/activity.ts";
import { analyticsRoutes } from "./http/routes/analytics.ts";
import { codeforcesRoutes } from "./http/routes/codeforces.ts";
import { githubRoutes } from "./http/routes/github.ts";
import { healthRoutes } from "./http/routes/health.ts";
import { integrationRoutes } from "./http/routes/integrations.ts";
import { leetcodeRoutes } from "./http/routes/leetcode.ts";
import { meRoutes } from "./http/routes/me.ts";
import { syncRoutes } from "./http/routes/sync.ts";
import { wakatimeRoutes } from "./http/routes/wakatime.ts";
import type { AppDeps, AppEnv } from "./http/types.ts";

export const API_BASE_PATH = "/api/v1";

export interface CreatedApp {
  readonly app: OpenAPIHono<AppEnv>;
  readonly limiter: FixedWindowRateLimiter;
}

export function createApp(deps: AppDeps): CreatedApp {
  const app = new OpenAPIHono<AppEnv>();
  const startedAt = deps.now?.() ?? new Date();

  const limiter = new FixedWindowRateLimiter({
    max: deps.env.RATE_LIMIT_MAX,
    windowSeconds: deps.env.RATE_LIMIT_WINDOW_SECONDS,
    ...(deps.now !== undefined ? { now: deps.now } : {}),
  });

  app.onError(createErrorHandler(deps));
  app.notFound(notFoundHandler);

  app.use("*", requestId());
  app.use("*", accessLog(deps));
  // Order matters: see the comment on rateLimit().
  app.use("*", rateLimit(deps, limiter));
  app.use("*", authenticate(deps));

  const api = new OpenAPIHono<AppEnv>();
  api.route("/", healthRoutes(deps, startedAt));
  api.route("/", meRoutes(deps));
  api.route("/", integrationRoutes(deps));
  api.route("/", githubRoutes(deps));
  api.route("/", codeforcesRoutes(deps));
  api.route("/", leetcodeRoutes(deps));
  api.route("/", wakatimeRoutes(deps));
  api.route("/", activityRoutes(deps));
  api.route("/", analyticsRoutes(deps));
  api.route("/", syncRoutes(deps));
  app.route(API_BASE_PATH, api);

  app.openAPIRegistry.registerComponent("securitySchemes", "bearerAuth", {
    type: "http",
    scheme: "bearer",
    description:
      "A personal API key, created with `bun run key:create`. Send it as " +
      "`Authorization: Bearer <key>`. All endpoints require one except those " +
      "on the public allowlist.",
  });

  app.doc("/openapi.json", {
    openapi: "3.0.0",
    info: {
      title: "MeAPI - Personal Data API",
      version: "0.2.0",
      description:
        "A single-user system of record for personal digital activity.\n\n" +
        "**Timezone contract:** all timestamps are UTC; all dates and day " +
        "boundaries are in the configured profile timezone (Asia/Kolkata).\n\n" +
        "**Completeness contract:** missing data is reported as `null` with a " +
        "status of `NO_DATA`, never as `0`. A genuine zero carries the status " +
        "`NO_ACTIVITY`.",
    },
    servers: [{ url: "/", description: "This deployment" }],
    tags: [
      { name: "System", description: "Health and integration state" },
      { name: "Profile", description: "The owner profile" },
      { name: "GitHub", description: "Synced GitHub data, served from PostgreSQL" },
      { name: "Codeforces", description: "Synced Codeforces data, served from PostgreSQL" },
      { name: "Sync", description: "Trigger syncs and inspect job history and coverage" },
    ],
  });

  app.get("/docs", swaggerUI({ url: "/openapi.json" }));

  // Convenience redirect; the real endpoint is versioned.
  app.get("/", (c) => c.redirect("/docs", 302));

  return { app, limiter };
}
