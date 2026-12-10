/**
 * Unified activity endpoints: the cross-provider timeline and heatmap.
 *
 * ---------------------------------------------------------------------------
 * AUTHORIZATION HAPPENS BEFORE AGGREGATION
 * ---------------------------------------------------------------------------
 * Every handler resolves a `Visibility` from the key's scopes FIRST and passes
 * it into the query layer, where it becomes part of the SQL WHERE clause. No
 * aggregate is ever computed over a row the key may not see, so a total cannot
 * leak private activity by being larger than its public subtotal
 * (requirement 12). The row set each number was computed over is echoed back
 * in `data.visibility`.
 *
 * A unified endpoint serves exactly the providers the key is entitled to. A
 * `read:codeforces`-only key gets Codeforces activity and no indication of
 * whether GitHub data exists; a key with no provider scope gets 403.
 *
 * ---------------------------------------------------------------------------
 * /activity VERSUS /activity/timeline
 * ---------------------------------------------------------------------------
 * `/activity` is the flat, cursor-paginated feed - the one to page through.
 * `/activity/timeline` is the same events GROUPED BY LOCAL DAY with per-day
 * counts, which is the shape a timeline view actually renders. Same rows, same
 * visibility, different shape.
 */
import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import {
  HeatmapRangeError,
  MAX_HEATMAP_DAYS,
  queryHeatmap,
} from "../../analytics/heatmap.ts";
import {
  InvalidCursorError,
  queryActivityCounts,
  queryActivityTypes,
  queryTimeline,
  type TimelineEntry,
} from "../../analytics/timeline.ts";
import {
  describeVisibility,
  isBlind,
  resolveVisibility,
} from "../../analytics/visibility.ts";
import { errors } from "../../lib/errors.ts";
import {
  endOfLocalMonth,
  endOfLocalWeek,
  startOfLocalMonth,
  startOfLocalWeek,
  todayLocalDate,
  type LocalDate,
} from "../../lib/time.ts";
import type { Provider } from "../../generated/prisma/enums.ts";
import { requireAnyProviderScope } from "../middleware/auth.ts";
import { buildMeta } from "../meta.ts";
import { envelope, ErrorSchema } from "../schemas/common.ts";
import type { AppDeps, AppEnv } from "../types.ts";

const AUTH_RESPONSES = {
  401: { content: { "application/json": { schema: ErrorSchema } }, description: "No key" },
  403: {
    content: { "application/json": { schema: ErrorSchema } },
    description: "The key holds no provider read scope",
  },
} as const;

const PROVIDERS = ["GITHUB", "CODEFORCES", "LEETCODE", "WAKATIME"] as const;

const VisibilitySchema = z.object({
  providers: z.array(z.string()),
  includesPrivateActivity: z.boolean(),
  includesProjectNames: z.boolean(),
  scope: z.string(),
  note: z.string(),
});

const TimelineEntrySchema = z.object({
  id: z.string(),
  provider: z.string(),
  domain: z.string(),
  type: z.string(),
  occurredAt: z.string().nullable().openapi({
    description:
      "The canonical UTC instant, or null when the provider reported only a " +
      "date. Null is deliberate: a daily coding summary covers 00:00-23:59 " +
      "and has no moment, so `localDate` is authoritative for those records.",
  }),
  localDate: z.string(),
  timestampPrecision: z.enum(["EXACT", "DATE_ONLY"]),
  title: z.string(),
  description: z.string().nullable(),
  url: z.string().nullable(),
  quantity: z.number(),
  unit: z.string(),
  visibility: z.enum(["PUBLIC", "PRIVATE"]),
  provenance: z.string(),
  source: z.object({ table: z.string(), naturalKey: z.string() }),
  metadata: z.record(z.string(), z.unknown()),
});

const DayGroupSchema = z.object({
  date: z.string(),
  count: z.number().int(),
  byProvider: z.record(z.string(), z.number().int()),
  byType: z.record(z.string(), z.number().int()),
  entries: z.array(TimelineEntrySchema),
});

/** Groups entries by local date, preserving the feed's ordering. */
function groupByDay(entries: readonly TimelineEntry[]): Array<z.infer<typeof DayGroupSchema>> {
  const order: string[] = [];
  const buckets = new Map<string, TimelineEntry[]>();
  for (const entry of entries) {
    if (!buckets.has(entry.localDate)) {
      buckets.set(entry.localDate, []);
      order.push(entry.localDate);
    }
    buckets.get(entry.localDate)?.push(entry);
  }
  return order.map((date) => {
    const bucket = buckets.get(date) ?? [];
    const byProvider: Record<string, number> = {};
    const byType: Record<string, number> = {};
    for (const entry of bucket) {
      byProvider[entry.provider] = (byProvider[entry.provider] ?? 0) + 1;
      byType[entry.type] = (byType[entry.type] ?? 0) + 1;
    }
    return { date, count: bucket.length, byProvider, byType, entries: bucket };
  });
}

export function activityRoutes(deps: AppDeps): OpenAPIHono<AppEnv> {
  const app = new OpenAPIHono<AppEnv>();

  const today = (): LocalDate => todayLocalDate(deps.env.APP_TIMEZONE, deps.now?.() ?? new Date());

  /** Resolves visibility or throws 403. Called before any query runs. */
  function visibilityOf(c: { get: (key: "apiKey") => { scopes: string[] } | null }) {
    const apiKey = c.get("apiKey");
    if (apiKey === null) throw errors.unauthorized();
    const visibility = resolveVisibility(apiKey.scopes);
    if (isBlind(visibility)) {
      throw errors.forbidden(
        "This key holds no provider read scope, so there is nothing to " +
          "aggregate. Grant at least one of read:github, read:codeforces, " +
          "read:leetcode or read:wakatime.",
      );
    }
    return visibility;
  }

  // -------------------------------------------------------------------------
  // GET /activity - the flat, cursor-paginated feed
  // -------------------------------------------------------------------------
  app.openapi(
    createRoute({
      method: "get",
      path: "/activity",
      tags: ["Activity"],
      summary: "Unified cross-provider activity feed",
      description:
        "Deterministically ordered by `occurredAt DESC, id DESC`. The id " +
        "tiebreak matters: many commits share a timestamp, and without it " +
        "two pages of the same query could repeat or skip a row. Pagination " +
        "is keyset, not OFFSET, so the last page costs what the first does.\n\n" +
        "Only the providers this key may read are included, and private " +
        "activity contributes nothing unless the key holds " +
        "`read:github:private`.",
      security: [{ bearerAuth: [] }],
      middleware: [requireAnyProviderScope()] as const,
      request: {
        query: z.object({
          provider: z.string().optional().openapi({
            description: "Comma-separated provider filter, intersected with what the key may read.",
          }),
          type: z.string().optional().openapi({
            description: "Comma-separated activity-type filter (commit, problem_solved, ...).",
          }),
          from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
          to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
          limit: z.coerce.number().int().min(1).max(200).default(50).optional(),
          cursor: z.string().optional(),
        }),
      },
      responses: {
        200: {
          content: {
            "application/json": {
              schema: envelope(
                z.object({
                  entries: z.array(TimelineEntrySchema),
                  pagination: z.object({
                    limit: z.number().int(),
                    nextCursor: z.string().nullable(),
                    hasMore: z.boolean(),
                    ordering: z.string(),
                  }),
                  visibility: VisibilitySchema,
                  availableTypes: z.array(z.string()),
                }),
              ),
            },
          },
          description: "Activity feed",
        },
        400: { content: { "application/json": { schema: ErrorSchema } }, description: "Bad cursor" },
        ...AUTH_RESPONSES,
      },
    }),
    async (c) => {
      const visibility = visibilityOf(c);
      const query = c.req.valid("query");
      const limit = query.limit ?? 50;

      const providers = query.provider
        ?.split(",")
        .map((value) => value.trim().toUpperCase())
        .filter((value): value is Provider =>
          (PROVIDERS as readonly string[]).includes(value),
        );
      const types = query.type?.split(",").map((value) => value.trim()).filter((v) => v !== "");

      let page;
      try {
        page = await queryTimeline(deps.prisma, visibility, {
          ...(providers !== undefined && providers.length > 0 ? { providers } : {}),
          ...(types !== undefined && types.length > 0 ? { types } : {}),
          ...(query.from !== undefined ? { from: query.from as LocalDate } : {}),
          ...(query.to !== undefined ? { to: query.to as LocalDate } : {}),
          limit,
          ...(query.cursor !== undefined ? { cursor: query.cursor } : {}),
        });
      } catch (error) {
        if (error instanceof InvalidCursorError) throw errors.badRequest(error.message);
        throw error;
      }

      return c.json(
        {
          data: {
            entries: page.entries,
            pagination: {
              limit,
              nextCursor: page.nextCursor,
              hasMore: page.hasMore,
              ordering: "occurredAt DESC, id DESC (deterministic, keyset cursor)",
            },
            visibility: describeVisibility(visibility),
            availableTypes: await queryActivityTypes(deps.prisma, visibility),
          },
          meta: buildMeta(c, deps),
        },
        200,
      );
    },
  );

  // -------------------------------------------------------------------------
  // GET /activity/timeline - the same events, grouped by day
  // -------------------------------------------------------------------------
  app.openapi(
    createRoute({
      method: "get",
      path: "/activity/timeline",
      tags: ["Activity"],
      summary: "Unified activity grouped by local day",
      description:
        "The same rows as `/activity` under the same visibility, bucketed by " +
        "Asia/Kolkata calendar date with per-day provider and type counts - " +
        "the shape a timeline view renders. Page with the same cursor.",
      security: [{ bearerAuth: [] }],
      middleware: [requireAnyProviderScope()] as const,
      request: {
        query: z.object({
          provider: z.string().optional(),
          type: z.string().optional(),
          from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
          to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
          limit: z.coerce.number().int().min(1).max(200).default(100).optional(),
          cursor: z.string().optional(),
        }),
      },
      responses: {
        200: {
          content: {
            "application/json": {
              schema: envelope(
                z.object({
                  days: z.array(DayGroupSchema),
                  pagination: z.object({
                    limit: z.number().int(),
                    nextCursor: z.string().nullable(),
                    hasMore: z.boolean(),
                    note: z.string(),
                  }),
                  visibility: VisibilitySchema,
                }),
              ),
            },
          },
          description: "Grouped timeline",
        },
        400: { content: { "application/json": { schema: ErrorSchema } }, description: "Bad cursor" },
        ...AUTH_RESPONSES,
      },
    }),
    async (c) => {
      const visibility = visibilityOf(c);
      const query = c.req.valid("query");
      const limit = query.limit ?? 100;

      const providers = query.provider
        ?.split(",")
        .map((value) => value.trim().toUpperCase())
        .filter((value): value is Provider => (PROVIDERS as readonly string[]).includes(value));
      const types = query.type?.split(",").map((value) => value.trim()).filter((v) => v !== "");

      let page;
      try {
        page = await queryTimeline(deps.prisma, visibility, {
          ...(providers !== undefined && providers.length > 0 ? { providers } : {}),
          ...(types !== undefined && types.length > 0 ? { types } : {}),
          ...(query.from !== undefined ? { from: query.from as LocalDate } : {}),
          ...(query.to !== undefined ? { to: query.to as LocalDate } : {}),
          limit,
          ...(query.cursor !== undefined ? { cursor: query.cursor } : {}),
        });
      } catch (error) {
        if (error instanceof InvalidCursorError) throw errors.badRequest(error.message);
        throw error;
      }

      return c.json(
        {
          data: {
            days: groupByDay(page.entries),
            pagination: {
              limit,
              nextCursor: page.nextCursor,
              hasMore: page.hasMore,
              note:
                "`limit` bounds EVENTS, not days, so the last day in a page " +
                "may be partial - continue with the cursor before treating " +
                "its count as final.",
            },
            visibility: describeVisibility(visibility),
          },
          meta: buildMeta(c, deps),
        },
        200,
      );
    },
  );

  // -------------------------------------------------------------------------
  // Period shortcuts: today / weekly / monthly
  // -------------------------------------------------------------------------
  function periodRoute(
    path: string,
    summary: string,
    description: string,
    bounds: () => { from: LocalDate; to: LocalDate; label: string; partial: boolean },
  ): void {
    app.openapi(
      createRoute({
        method: "get",
        path,
        tags: ["Activity"],
        summary,
        description,
        security: [{ bearerAuth: [] }],
        middleware: [requireAnyProviderScope()] as const,
        responses: {
          200: {
            content: {
              "application/json": {
                schema: envelope(
                  z.object({
                    period: z.object({
                      label: z.string(),
                      from: z.string(),
                      to: z.string(),
                      isPartial: z.boolean(),
                      partialNote: z.string().nullable(),
                    }),
                    totalEvents: z.number().int(),
                    counts: z.array(
                      z.object({
                        provider: z.string(),
                        type: z.string(),
                        count: z.number().int(),
                        quantity: z.number(),
                      }),
                    ),
                    days: z.array(DayGroupSchema),
                    visibility: VisibilitySchema,
                  }),
                ),
              },
            },
            description: summary,
          },
          ...AUTH_RESPONSES,
        },
      }),
      async (c) => {
        const visibility = visibilityOf(c);
        const period = bounds();

        const [counts, page] = await Promise.all([
          queryActivityCounts(deps.prisma, visibility, period),
          queryTimeline(deps.prisma, visibility, {
            from: period.from,
            to: period.to,
            // A single period of personal activity does not need paging; the
            // cap is a safety bound, and `/activity` is the paginated route.
            limit: 200,
          }),
        ]);

        return c.json(
          {
            data: {
              period: {
                label: period.label,
                from: period.from,
                to: period.to,
                isPartial: period.partial,
                partialNote: period.partial
                  ? "This period is still in progress, so its totals are not " +
                    "comparable with a completed period of the same nominal " +
                    "length."
                  : null,
              },
              totalEvents: counts.reduce((sum, row) => sum + row.count, 0),
              counts,
              days: groupByDay(page.entries),
              visibility: describeVisibility(visibility),
            },
            meta: buildMeta(c, deps),
          },
          200,
        );
      },
    );
  }

  periodRoute(
    "/activity/today",
    "Today's activity in Asia/Kolkata",
    "Today is always partial: the day is not over, so its counts are a " +
      "lower bound and must not be compared against a completed day.",
    () => {
      const date = today();
      return { from: date, to: date, label: `today (${date})`, partial: true };
    },
  );

  periodRoute(
    "/activity/weekly",
    "This week's activity (Monday-Sunday, Asia/Kolkata)",
    "Weeks run Monday to Sunday per ISO-8601, which is also the Indian " +
      "convention - not the US Sunday-start week. The current week is partial " +
      "until Sunday ends.",
    () => {
      const date = today();
      const from = startOfLocalWeek(date);
      const to = endOfLocalWeek(date);
      return { from, to, label: `week of ${from}`, partial: to >= date };
    },
  );

  periodRoute(
    "/activity/monthly",
    "This calendar month's activity (Asia/Kolkata)",
    "The current month is partial until it ends. Comparing a partial month " +
      "against a whole previous month is the error requirement 6 forbids, so " +
      "`isPartial` is always reported.",
    () => {
      const date = today();
      const from = startOfLocalMonth(date);
      const to = endOfLocalMonth(date);
      return { from, to, label: date.slice(0, 7), partial: to >= date };
    },
  );

  // -------------------------------------------------------------------------
  // GET /activity/heatmap
  // -------------------------------------------------------------------------
  app.openapi(
    createRoute({
      method: "get",
      path: "/activity/heatmap",
      tags: ["Activity"],
      summary: "Per-day activity across providers, with units kept separate",
      description:
        "Each day returns NAMED measures with their own units - commits " +
        "(count), submissions (count), coding time (seconds) - and never a " +
        "combined score. Adding 3 commits to 7200 seconds produces a number " +
        "with no unit and no meaning, so this endpoint does not.\n\n" +
        "Every day also carries per-measure coverage: OBSERVED, " +
        "VERIFIED_ZERO (we looked and it was zero), PARTIAL (some " +
        "contributing capabilities cover the day) or UNKNOWN (we did not " +
        "look). A blank is never implied to be a zero.\n\n" +
        `Ranges are bounded to ${MAX_HEATMAP_DAYS} days.`,
      security: [{ bearerAuth: [] }],
      middleware: [requireAnyProviderScope()] as const,
      request: {
        query: z.object({
          from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
          to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
          year: z.coerce.number().int().min(2000).max(2100).optional().openapi({
            description: "Shorthand for a full calendar year; overrides from/to.",
          }),
        }),
      },
      responses: {
        200: {
          content: {
            "application/json": {
              schema: envelope(
                z.object({
                  from: z.string(),
                  to: z.string(),
                  measures: z.array(
                    z.object({
                      key: z.string(),
                      unit: z.string(),
                      label: z.string(),
                      zeroMeans: z.string().openapi({
                        description:
                          "What a VERIFIED_ZERO on this measure does and does " +
                          "not assert. For leetcode.accepted_observed it " +
                          "asserts nothing at all.",
                      }),
                    }),
                  ),
                  days: z.array(
                    z.object({
                      date: z.string(),
                      measures: z.record(z.string(), z.number()),
                      coverage: z.record(z.string(), z.string()),
                      qualifyingActivity: z.boolean(),
                      overallCoverage: z.string(),
                      state: z.string(),
                    }),
                  ),
                  totals: z.record(z.string(), z.number()),
                  summary: z.object({
                    daysInRange: z.number().int(),
                    daysObserved: z.number().int(),
                    daysVerifiedZero: z.number().int(),
                    daysPartial: z.number().int(),
                    daysUnknown: z.number().int(),
                    daysFuture: z.number().int().openapi({
                      description:
                        "Dates that have not happened. Distinct from UNKNOWN: " +
                        "nobody failed to collect them, and they must not " +
                        "dilute a coverage percentage or break a streak.",
                    }),
                    daysWithActivity: z.number().int().openapi({
                      description:
                        "ORTHOGONAL to the four coverage counts, which " +
                        "partition daysInRange. A day can have activity and " +
                        "still be PARTIAL.",
                    }),
                    coverageStatesPartitionTheRange: z.literal(true),
                    coveredFrom: z.string().nullable(),
                    coveredTo: z.string().nullable(),
                    unknownRanges: z.array(z.object({ from: z.string(), to: z.string() })),
                    limitations: z.array(z.string()),
                  }),
                  unitsAreNotComparable: z.literal(true),
                  visibility: VisibilitySchema,
                }),
              ),
            },
          },
          description: "Heatmap",
        },
        400: {
          content: { "application/json": { schema: ErrorSchema } },
          description: "Range too wide or inverted",
        },
        ...AUTH_RESPONSES,
      },
    }),
    async (c) => {
      const visibility = visibilityOf(c);
      const query = c.req.valid("query");
      const date = today();

      const range =
        query.year !== undefined
          ? {
              from: `${query.year}-01-01` as LocalDate,
              to: `${query.year}-12-31` as LocalDate,
            }
          : {
              // Default: the trailing year ending today, which is the view a
              // contribution graph shows.
              from: (query.from ?? `${Number(date.slice(0, 4)) - 1}${date.slice(4)}`) as LocalDate,
              to: (query.to ?? date) as LocalDate,
            };

      let result;
      try {
        result = await queryHeatmap(
          deps.prisma,
          visibility,
          range,
          deps.env.APP_TIMEZONE,
          deps.now?.() ?? new Date(),
        );
      } catch (error) {
        if (error instanceof HeatmapRangeError) throw errors.badRequest(error.message);
        throw error;
      }

      return c.json(
        { data: { ...result, visibility: describeVisibility(visibility) }, meta: buildMeta(c, deps) },
        200,
      );
    },
  );

  return app;
}
