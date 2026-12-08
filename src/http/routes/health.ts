/**
 * GET /api/v1/health - the one public endpoint that touches the database.
 *
 * It reports liveness and nothing else: no provider names, no record counts, no
 * configuration. A health endpoint is the most-scraped URL on any service, so
 * it is the worst place to leak a deployment's shape.
 *
 * Returns 503 when the database is unreachable. A 200 with {"status":"down"}
 * would be invisible to every uptime checker in existence.
 */
import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { checkDatabaseHealth } from "../../db/client.ts";
import { todayLocalDate } from "../../lib/time.ts";
import { buildMeta } from "../meta.ts";
import { envelope, HealthSchema } from "../schemas/common.ts";
import type { AppDeps, AppEnv } from "../types.ts";

/** Kept in step with package.json by hand; there is no bundler to inject it. */
const VERSION = "0.2.0";

const ResponseSchema = envelope(HealthSchema);

const healthRoute = createRoute({
  method: "get",
  path: "/health",
  tags: ["System"],
  summary: "Liveness and database connectivity",
  description:
    "Public endpoint. Reports process uptime, configured timezone, canonical " +
    "UTC server time and database reachability. Returns 503 when the database " +
    "cannot be reached.",
  responses: {
    200: {
      content: { "application/json": { schema: ResponseSchema } },
      description: "Service is healthy",
    },
    503: {
      content: { "application/json": { schema: ResponseSchema } },
      description: "Database unreachable",
    },
  },
});

const MigrationCountSchema = z.array(z.object({ count: z.coerce.number() }));

export function healthRoutes(deps: AppDeps, startedAt: Date): OpenAPIHono<AppEnv> {
  const app = new OpenAPIHono<AppEnv>();

  app.openapi(healthRoute, async (c) => {
    const now = deps.now?.() ?? new Date();
    const database = await checkDatabaseHealth(deps.prisma);

    let migrationsApplied: number | null = null;
    if (database.ok) {
      try {
        const rows = await deps.prisma.$queryRaw`
          SELECT count(*)::int AS count
          FROM "_prisma_migrations"
          WHERE "finished_at" IS NOT NULL AND "rolled_back_at" IS NULL
        `;
        migrationsApplied = MigrationCountSchema.parse(rows)[0]?.count ?? null;
      } catch {
        // A reachable database with no migrations table is a real condition
        // (fresh volume, wrong database); report it as unknown, not as zero.
        migrationsApplied = null;
      }
    }

    const data = {
      status: database.ok ? ("ok" as const) : ("down" as const),
      version: deps.env.NODE_ENV === "test" ? "test" : VERSION,
      uptimeSeconds: Math.max(0, Math.floor((now.getTime() - startedAt.getTime()) / 1000)),
      timezone: deps.env.APP_TIMEZONE,
      serverTimeUtc: now.toISOString(),
      localDate: todayLocalDate(deps.env.APP_TIMEZONE, now),
      database: {
        status: database.ok ? ("up" as const) : ("down" as const),
        latencyMs: database.latencyMs,
        migrationsApplied,
      },
    };

    if (!database.ok) {
      // Logged with detail, returned without it: pg error text can contain the
      // host, port and user from the connection string.
      deps.logger.error("health check failed", { error: database.error });
      return c.json({ data, meta: buildMeta(c, deps) }, 503);
    }

    return c.json({ data, meta: buildMeta(c, deps) }, 200);
  });

  return app;
}
