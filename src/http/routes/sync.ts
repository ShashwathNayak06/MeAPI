/**
 * Sync control and history endpoints.
 *
 * POST endpoints are non-blocking by design: a full GitHub backfill takes
 * minutes to hours, so the request returns a job id immediately and the caller
 * polls GET /sync/jobs/:id. Blocking would mean an HTTP timeout decides when a
 * backfill stops, which is a terrible way to run one.
 *
 * Because the run continues after the response, the engine - not the request -
 * owns its lifetime. The run is registered with the SyncRunner so a shutdown
 * can abort it cleanly.
 */
import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { errors } from "../../lib/errors.ts";
import { dbDateToLocalDate } from "../../lib/time.ts";
import { listProviderKeys } from "../../providers/registry.ts";
import type { ProviderKey } from "../../providers/types.ts";
import { requireScope } from "../middleware/auth.ts";
import { buildMeta } from "../meta.ts";
import { envelope, ErrorSchema, ProviderSchema } from "../schemas/common.ts";
import type { AppDeps, AppEnv } from "../types.ts";

const JobSchema = z.object({
  id: z.string(),
  provider: ProviderSchema,
  mode: z.string(),
  trigger: z.string(),
  status: z.string(),
  startedAt: z.string().nullable(),
  finishedAt: z.string().nullable(),
  durationMs: z.number().int().nullable(),
  recordsFetched: z.number().int(),
  recordsCreated: z.number().int(),
  recordsUpdated: z.number().int(),
  recordsSkipped: z.number().int(),
  degradedCapabilities: z.array(z.string()),
  errorKind: z.string().nullable(),
  errorMessage: z.string().nullable(),
});

const AcceptedSchema = z.object({
  jobId: z.string().nullable(),
  provider: ProviderSchema,
  status: z.string(),
  skipReason: z.string().nullable(),
  message: z.string(),
});

export function syncRoutes(deps: AppDeps): OpenAPIHono<AppEnv> {
  const app = new OpenAPIHono<AppEnv>();

  if (deps.syncRunner === undefined) {
    // The routes still exist and answer honestly, so the API surface does not
    // change depending on whether a runner was wired in.
    app.openapi(
      createRoute({
        method: "get",
        path: "/sync/status",
        tags: ["Sync"],
        summary: "Synchronisation state per provider",
        security: [{ bearerAuth: [] }],
        middleware: [requireScope("read:system")] as const,
        responses: {
          501: {
            content: { "application/json": { schema: ErrorSchema } },
            description: "No sync runner configured in this process",
          },
        },
      }),
      () => {
        throw errors.notImplemented("Synchronisation");
      },
    );
    return app;
  }

  const runner = deps.syncRunner;

  // -------------------------------------------------------------------------
  // GET /sync/status
  // -------------------------------------------------------------------------
  app.openapi(
    createRoute({
      method: "get",
      path: "/sync/status",
      tags: ["Sync"],
      summary: "Synchronisation state, coverage and in-flight runs",
      security: [{ bearerAuth: [] }],
      middleware: [requireScope("read:system")] as const,
      responses: {
        200: {
          content: {
            "application/json": {
              schema: envelope(
                z.object({
                  schedulerEnabled: z.boolean(),
                  running: z.array(z.object({ provider: z.string(), jobId: z.string() })),
                  providers: z.array(
                    z.object({
                      provider: ProviderSchema,
                      enabled: z.boolean(),
                      registered: z.boolean(),
                      lastSuccessfulSyncAt: z.string().nullable(),
                      consecutiveFailures: z.number().int(),
                      backoffUntil: z.string().nullable(),
                      lastErrorMessage: z.string().nullable(),
                      coverage: z.array(
                        z.object({
                          capability: z.string(),
                          earliestSyncedDate: z.string().nullable(),
                          latestSyncedDate: z.string().nullable(),
                          backfillCompleted: z.boolean(),
                          historyLimitReason: z.string().nullable(),
                          cursorUpdatedAt: z.string().nullable(),
                        }),
                      ),
                      unresolvedGaps: z.array(
                        z.object({
                          capability: z.string(),
                          startDate: z.string(),
                          endDate: z.string(),
                          reason: z.string(),
                        }),
                      ),
                      lastJob: JobSchema.nullable(),
                    }),
                  ),
                }),
              ),
            },
          },
          description: "Sync status",
        },
        401: { content: { "application/json": { schema: ErrorSchema } }, description: "No key" },
        403: { content: { "application/json": { schema: ErrorSchema } }, description: "No scope" },
      },
    }),
    async (c) => {
      const [integrations, coverage, gaps, recentJobs] = await Promise.all([
        deps.prisma.integration.findMany(),
        deps.prisma.providerCoverage.findMany(),
        deps.prisma.coverageGap.findMany({ where: { resolvedAt: null } }),
        deps.prisma.syncJob.findMany({ orderBy: { createdAt: "desc" }, take: 50 }),
      ]);

      const registered = new Set(listProviderKeys());

      const providers = integrations.map((integration) => {
        const lastJob =
          recentJobs.find((job) => job.provider === integration.provider) ?? null;
        return {
          provider: integration.provider,
          enabled: integration.enabled,
          registered: registered.has(integration.provider as ProviderKey),
          lastSuccessfulSyncAt: integration.lastSuccessfulSyncAt?.toISOString() ?? null,
          consecutiveFailures: integration.consecutiveFailures,
          backoffUntil: integration.backoffUntil?.toISOString() ?? null,
          lastErrorMessage: integration.lastErrorMessage,
          coverage: coverage
            .filter((row) => row.provider === integration.provider)
            .map((row) => ({
              capability: row.capability,
              earliestSyncedDate:
                row.earliestSyncedDate === null
                  ? null
                  : dbDateToLocalDate(row.earliestSyncedDate),
              latestSyncedDate:
                row.latestSyncedDate === null ? null : dbDateToLocalDate(row.latestSyncedDate),
              backfillCompleted: row.backfillCompleted,
              historyLimitReason: row.historyLimitReason,
              cursorUpdatedAt: row.cursorUpdatedAt?.toISOString() ?? null,
            })),
          unresolvedGaps: gaps
            .filter((gap) => gap.provider === integration.provider)
            .map((gap) => ({
              capability: gap.capability,
              startDate: dbDateToLocalDate(gap.startDate),
              endDate: dbDateToLocalDate(gap.endDate),
              reason: gap.reason,
            })),
          lastJob: lastJob === null ? null : serializeJob(lastJob),
        };
      });

      return c.json(
        {
          data: {
            schedulerEnabled: deps.env.SYNC_SCHEDULER_ENABLED,
            running: runner.inFlight(),
            providers,
          },
          meta: buildMeta(c, deps),
        },
        200,
      );
    },
  );

  // -------------------------------------------------------------------------
  // GET /sync/jobs
  // -------------------------------------------------------------------------
  app.openapi(
    createRoute({
      method: "get",
      path: "/sync/jobs",
      tags: ["Sync"],
      summary: "Synchronisation job history",
      security: [{ bearerAuth: [] }],
      middleware: [requireScope("read:system")] as const,
      request: {
        query: z.object({
          provider: ProviderSchema.optional(),
          status: z.string().optional(),
          limit: z.coerce.number().int().min(1).max(100).default(25).optional(),
        }),
      },
      responses: {
        200: {
          content: {
            "application/json": { schema: envelope(z.object({ jobs: z.array(JobSchema) })) },
          },
          description: "Jobs, newest first",
        },
        401: { content: { "application/json": { schema: ErrorSchema } }, description: "No key" },
        403: { content: { "application/json": { schema: ErrorSchema } }, description: "No scope" },
      },
    }),
    async (c) => {
      const query = c.req.valid("query");
      const jobs = await deps.prisma.syncJob.findMany({
        where: {
          ...(query.provider !== undefined ? { provider: query.provider } : {}),
          ...(query.status !== undefined ? { status: query.status as never } : {}),
        },
        orderBy: { createdAt: "desc" },
        take: query.limit ?? 25,
      });
      return c.json(
        { data: { jobs: jobs.map(serializeJob) }, meta: buildMeta(c, deps) },
        200,
      );
    },
  );

  // -------------------------------------------------------------------------
  // GET /sync/jobs/{id} - one job plus its log
  // -------------------------------------------------------------------------
  app.openapi(
    createRoute({
      method: "get",
      path: "/sync/jobs/{id}",
      tags: ["Sync"],
      summary: "One job and its log lines",
      security: [{ bearerAuth: [] }],
      middleware: [requireScope("read:system")] as const,
      request: { params: z.object({ id: z.string() }) },
      responses: {
        200: {
          content: {
            "application/json": {
              schema: envelope(
                z.object({
                  job: JobSchema,
                  logs: z.array(
                    z.object({
                      level: z.string(),
                      step: z.string(),
                      message: z.string(),
                      createdAt: z.string(),
                    }),
                  ),
                }),
              ),
            },
          },
          description: "Job detail",
        },
        401: { content: { "application/json": { schema: ErrorSchema } }, description: "No key" },
        404: { content: { "application/json": { schema: ErrorSchema } }, description: "Unknown job" },
      },
    }),
    async (c) => {
      const { id } = c.req.valid("param");
      const job = await deps.prisma.syncJob.findUnique({ where: { id } });
      if (job === null) throw errors.notFound("Sync job");

      const logs = await deps.prisma.syncLog.findMany({
        where: { syncJobId: id },
        orderBy: { createdAt: "asc" },
        take: 500,
      });

      return c.json(
        {
          data: {
            job: serializeJob(job),
            logs: logs.map((line) => ({
              level: line.level,
              step: line.step,
              message: line.message,
              createdAt: line.createdAt.toISOString(),
            })),
          },
          meta: buildMeta(c, deps),
        },
        200,
      );
    },
  );

  // -------------------------------------------------------------------------
  // POST /sync and POST /sync/{provider}
  // -------------------------------------------------------------------------
  const triggerBody = z
    .object({
      mode: z.enum(["FULL_BACKFILL", "INCREMENTAL"]).default("INCREMENTAL").optional(),
      capabilities: z.array(z.string()).optional(),
    })
    .optional();

  app.openapi(
    createRoute({
      method: "post",
      path: "/sync",
      tags: ["Sync"],
      summary: "Trigger a sync for every registered provider",
      description:
        "Returns immediately with one job id per provider. Does NOT wait for " +
        "the sync to finish - poll GET /sync/jobs/{id}.",
      security: [{ bearerAuth: [] }],
      middleware: [requireScope("write:sync")] as const,
      request: { body: { content: { "application/json": { schema: triggerBody } }, required: false } },
      responses: {
        202: {
          content: {
            "application/json": {
              schema: envelope(z.object({ accepted: z.array(AcceptedSchema) })),
            },
          },
          description: "Accepted",
        },
        401: { content: { "application/json": { schema: ErrorSchema } }, description: "No key" },
        403: { content: { "application/json": { schema: ErrorSchema } }, description: "No scope" },
      },
    }),
    async (c) => {
      const body = await readBody(c);
      const keys = listProviderKeys();
      const accepted = keys.map((provider) =>
        runner.dispatch({
          provider,
          mode: body?.mode ?? "INCREMENTAL",
          trigger: "MANUAL",
          ...(body?.capabilities !== undefined ? { capabilities: body.capabilities } : {}),
          force: true,
        }),
      );

      return c.json(
        {
          data: {
            accepted: accepted.map((entry) => ({
              jobId: entry.jobId,
              provider: entry.provider,
              status: entry.status,
              skipReason: entry.skipReason ?? null,
              message: entry.message,
            })),
          },
          meta: buildMeta(c, deps),
        },
        202,
      );
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/sync/{provider}",
      tags: ["Sync"],
      summary: "Trigger a sync for one provider",
      security: [{ bearerAuth: [] }],
      middleware: [requireScope("write:sync")] as const,
      request: {
        params: z.object({ provider: z.string() }),
        body: { content: { "application/json": { schema: triggerBody } }, required: false },
      },
      responses: {
        202: {
          content: { "application/json": { schema: envelope(AcceptedSchema) } },
          description: "Accepted",
        },
        401: { content: { "application/json": { schema: ErrorSchema } }, description: "No key" },
        403: { content: { "application/json": { schema: ErrorSchema } }, description: "No scope" },
        404: {
          content: { "application/json": { schema: ErrorSchema } },
          description: "Unknown or unregistered provider",
        },
        409: {
          content: { "application/json": { schema: ErrorSchema } },
          description: "A sync for this provider is already running",
        },
      },
    }),
    async (c) => {
      const { provider } = c.req.valid("param");
      const key = provider.toUpperCase() as ProviderKey;
      if (!listProviderKeys().includes(key)) {
        throw errors.notFound(`Provider '${provider}' (not registered in this process)`);
      }

      const body = await readBody(c);
      const entry = runner.dispatch({
        provider: key,
        mode: body?.mode ?? "INCREMENTAL",
        trigger: "MANUAL",
        ...(body?.capabilities !== undefined ? { capabilities: body.capabilities } : {}),
        force: true,
      });

      // A run already in flight is a genuine conflict, not a silent no-op.
      if (entry.status === "ALREADY_RUNNING") {
        throw errors.conflict(
          `A sync for ${key} is already running. Poll GET /api/v1/sync/status.`,
        );
      }

      return c.json(
        {
          data: {
            jobId: entry.jobId,
            provider: entry.provider,
            status: entry.status,
            skipReason: entry.skipReason ?? null,
            message: entry.message,
          },
          meta: buildMeta(c, deps),
        },
        202,
      );
    },
  );

  return app;
}

function serializeJob(job: {
  id: string;
  provider: string;
  mode: string;
  trigger: string;
  status: string;
  startedAt: Date | null;
  finishedAt: Date | null;
  durationMs: number | null;
  recordsFetched: number;
  recordsCreated: number;
  recordsUpdated: number;
  recordsSkipped: number;
  degradedCapabilities: string[];
  errorKind: string | null;
  errorMessage: string | null;
}): z.infer<typeof JobSchema> {
  return {
    id: job.id,
    provider: job.provider as never,
    mode: job.mode,
    trigger: job.trigger,
    status: job.status,
    startedAt: job.startedAt?.toISOString() ?? null,
    finishedAt: job.finishedAt?.toISOString() ?? null,
    durationMs: job.durationMs,
    recordsFetched: job.recordsFetched,
    recordsCreated: job.recordsCreated,
    recordsUpdated: job.recordsUpdated,
    recordsSkipped: job.recordsSkipped,
    degradedCapabilities: job.degradedCapabilities,
    errorKind: job.errorKind,
    errorMessage: job.errorMessage,
  };
}

/** Tolerates an absent or empty body, which is the common case for a trigger. */
async function readBody(
  c: { req: { json: () => Promise<unknown> } },
): Promise<{ mode?: "FULL_BACKFILL" | "INCREMENTAL"; capabilities?: string[] } | null> {
  try {
    const parsed = (await c.req.json()) as {
      mode?: "FULL_BACKFILL" | "INCREMENTAL";
      capabilities?: string[];
    };
    return parsed ?? null;
  } catch {
    return null;
  }
}
