/**
 * WakaTime read endpoints.
 *
 * Three rules shape every response here.
 *
 * SECONDS ARE THE DATA. Every duration is returned as `seconds`, with `hours`,
 * `minutes` and `text` alongside purely for display (requirement 3). A
 * consumer that wants to compute anything uses `seconds`.
 *
 * DIMENSIONS ARE NOT ADDITIVE. Languages, projects, editors, operating systems
 * and categories are five decompositions of the SAME seconds (requirement 9).
 * Each one sums to roughly the day's total; adding two of them together
 * double-counts. Every breakdown response carries `dimensionsAreAdditive:
 * false` and says which total it decomposes.
 *
 * PROJECT NAMES ARE RESTRICTED. A project name routinely identifies a client,
 * an employer or an unreleased product (requirement 8), so `/projects` needs
 * the narrower `read:wakatime:projects` scope and `/stats` withholds project
 * names without it - the same treatment GitHub private repository metadata
 * gets, with an explicit `withheldReason` rather than a silent omission.
 *
 * And one thing these endpoints deliberately do NOT do: present coding time as
 * a measure of productivity (requirement 10). Time at an editor is time at an
 * editor. `/stats` says so in its own description rather than leaving the
 * inference to the reader.
 */
import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { hasScope } from "../../lib/api-keys.ts";
import { humanizeSeconds } from "../../providers/wakatime/normalize.ts";
import { dbDateToLocalDate, type LocalDate } from "../../lib/time.ts";
import { requireScope } from "../middleware/auth.ts";
import { buildMeta } from "../meta.ts";
import { providerContext, resolveProviderCompleteness } from "../provider-freshness.ts";
import { envelope, ErrorSchema } from "../schemas/common.ts";
import type { AppDeps, AppEnv } from "../types.ts";
import type { BreakdownDimension } from "../../generated/prisma/enums.ts";

const AUTH_RESPONSES = {
  401: { content: { "application/json": { schema: ErrorSchema } }, description: "No key" },
  403: { content: { "application/json": { schema: ErrorSchema } }, description: "No scope" },
} as const;

/** The duration shape used everywhere: canonical seconds plus presentation. */
const DurationSchema = z.object({
  seconds: z.number().int(),
  hours: z.number().int(),
  minutes: z.number().int(),
  text: z.string(),
});

const BreakdownRowSchema = z.object({
  name: z.string(),
  duration: DurationSchema,
  /** Share of the total this dimension decomposes, not of all dimensions. */
  percentOfTotal: z.number().nullable(),
  days: z.number().int(),
});

const DateRange = z.object({
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
});

const NON_ADDITIVE_NOTE =
  "Languages, projects, editors, operating systems and categories are five " +
  "different decompositions of the SAME coding seconds. Each sums to roughly " +
  "the grand total; summing across dimensions multiplies the real figure. " +
  "`percentOfTotal` is a share of the grand total, not of a dimension sum.";

const PROJECTS_WITHHELD =
  "Requires the read:wakatime:projects scope: project names can identify a " +
  "client, an employer or an unreleased product, so they are restricted by " +
  "default even though the durations themselves are not.";

export function wakatimeRoutes(deps: AppDeps): OpenAPIHono<AppEnv> {
  const app = new OpenAPIHono<AppEnv>();

  /** Days in the requested range, newest first. */
  async function daysIn(range: { from?: string; to?: string }) {
    return deps.prisma.codingDaySummary.findMany({
      where: {
        provider: "WAKATIME",
        ...(range.from !== undefined || range.to !== undefined
          ? {
              date: {
                ...(range.from !== undefined ? { gte: new Date(`${range.from}T00:00:00Z`) } : {}),
                ...(range.to !== undefined ? { lte: new Date(`${range.to}T00:00:00Z`) } : {}),
              },
            }
          : {}),
      },
      orderBy: { date: "desc" },
    });
  }

  /**
   * Aggregates one dimension over a date range.
   *
   * `percentOfTotal` is recomputed against the grand total of the same range
   * rather than averaging the provider's per-day percentages, which would
   * weight a 5-minute day the same as an 8-hour one.
   */
  async function aggregateDimension(
    dimension: BreakdownDimension,
    range: { from?: string; to?: string },
  ): Promise<{
    rows: Array<z.infer<typeof BreakdownRowSchema>>;
    totalSeconds: number;
    dayCount: number;
  }> {
    const summaries = await daysIn(range);
    const summaryIds = summaries.map((row) => row.id);
    const totalSeconds = summaries.reduce((sum, row) => sum + row.totalSeconds, 0);

    if (summaryIds.length === 0) {
      return { rows: [], totalSeconds: 0, dayCount: 0 };
    }

    const grouped = await deps.prisma.codingBreakdown.groupBy({
      by: ["name"],
      where: { dimension, summaryId: { in: summaryIds } },
      _sum: { seconds: true },
      _count: { _all: true },
    });

    const rows = grouped
      .map((row) => {
        const seconds = row._sum.seconds ?? 0;
        return {
          name: row.name,
          duration: humanizeSeconds(seconds),
          percentOfTotal:
            totalSeconds === 0 ? null : Math.round((seconds / totalSeconds) * 10000) / 100,
          days: row._count._all,
        };
      })
      .sort((a, b) => b.duration.seconds - a.duration.seconds);

    return { rows, totalSeconds, dayCount: summaries.length };
  }

  /** Builds one breakdown endpoint; all five differ only in the dimension. */
  function breakdownRoute(
    path: string,
    dimension: BreakdownDimension,
    summary: string,
    options: { restricted?: boolean } = {},
  ): void {
    app.openapi(
      createRoute({
        method: "get",
        path,
        tags: ["WakaTime"],
        summary,
        description:
          NON_ADDITIVE_NOTE +
          (options.restricted === true ? ` ${PROJECTS_WITHHELD}` : ""),
        security: [{ bearerAuth: [] }],
        middleware: [
          requireScope(
            options.restricted === true ? "read:wakatime:projects" : "read:wakatime",
          ),
        ] as const,
        request: { query: DateRange },
        responses: {
          200: {
            content: {
              "application/json": {
                schema: envelope(
                  z.object({
                    dimension: z.string(),
                    entries: z.array(BreakdownRowSchema),
                    decomposes: DurationSchema,
                    daysCovered: z.number().int(),
                    dimensionsAreAdditive: z.literal(false),
                    note: z.string(),
                    completeness: z.object({
                      status: z.string(),
                      reason: z.string().nullable(),
                    }),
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
        const query = c.req.valid("query");
        const result = await aggregateDimension(dimension, query);
        const context = await providerContext(deps, "WAKATIME", "daily_summaries");
        const completeness = await resolveProviderCompleteness(
          deps,
          "WAKATIME",
          context,
          result.dayCount,
          {
            ...(query.from !== undefined ? { from: query.from as LocalDate } : {}),
            ...(query.to !== undefined ? { to: query.to as LocalDate } : {}),
          },
        );

        return c.json(
          {
            data: {
              dimension,
              entries: result.rows,
              decomposes: humanizeSeconds(result.totalSeconds),
              daysCovered: result.dayCount,
              dimensionsAreAdditive: false as const,
              note: NON_ADDITIVE_NOTE,
              completeness: { status: completeness.status, reason: completeness.reason },
            },
            meta: buildMeta(c, deps, {
              freshness: context.freshness,
              definitions: ["coding.seconds"],
            }),
          },
          200,
        );
      },
    );
  }

  // -------------------------------------------------------------------------
  // GET /wakatime/profile
  // -------------------------------------------------------------------------
  app.openapi(
    createRoute({
      method: "get",
      path: "/wakatime/profile",
      tags: ["WakaTime"],
      summary: "Stored WakaTime profile",
      description:
        "`providerTimezone` is the zone WakaTime aggregated every stored day " +
        "in. When it differs from `appTimezone` the stored dates are the " +
        "provider's, because an already-summed day cannot be re-cut into " +
        "another zone - see meta.freshness.coverage.limitations.",
      security: [{ bearerAuth: [] }],
      middleware: [requireScope("read:wakatime")] as const,
      responses: {
        200: {
          content: {
            "application/json": {
              schema: envelope(
                z.object({
                  username: z.string().nullable(),
                  displayName: z.string().nullable(),
                  fullName: z.string().nullable(),
                  website: z.string().nullable(),
                  city: z.string().nullable(),
                  providerTimezone: z.string().nullable(),
                  appTimezone: z.string(),
                  timezoneMatchesApp: z.boolean().nullable(),
                  accountCreatedAt: z.string().nullable(),
                  lastHeartbeatAt: z.string().nullable(),
                  lastPluginName: z.string().nullable(),
                  plan: z.string().nullable(),
                  hasPremiumFeatures: z.boolean().nullable(),
                }),
              ),
            },
          },
          description: "Profile",
        },
        ...AUTH_RESPONSES,
      },
    }),
    async (c) => {
      const integration = await deps.prisma.integration.findUnique({
        where: { provider: "WAKATIME" },
      });
      const settings = (integration?.settings ?? {}) as Record<string, unknown>;
      const str = (key: string): string | null => {
        const value = settings[key];
        return typeof value === "string" ? value : null;
      };
      const bool = (key: string): boolean | null => {
        const value = settings[key];
        return typeof value === "boolean" ? value : null;
      };
      const context = await providerContext(deps, "WAKATIME", "profile");

      return c.json(
        {
          data: {
            username: integration?.externalUsername ?? null,
            displayName: str("displayName"),
            fullName: str("fullName"),
            website: str("website"),
            city: str("city"),
            providerTimezone: str("providerTimezone"),
            appTimezone: deps.env.APP_TIMEZONE,
            timezoneMatchesApp: bool("timezoneMatchesApp"),
            accountCreatedAt: str("accountCreatedAt"),
            lastHeartbeatAt: str("lastHeartbeatAt"),
            lastPluginName: str("lastPluginName"),
            plan: str("plan"),
            hasPremiumFeatures: bool("hasPremiumFeatures"),
          },
          meta: buildMeta(c, deps, { freshness: context.freshness }),
        },
        200,
      );
    },
  );

  // -------------------------------------------------------------------------
  // GET /wakatime/stats
  // -------------------------------------------------------------------------
  app.openapi(
    createRoute({
      method: "get",
      path: "/wakatime/stats",
      tags: ["WakaTime"],
      summary: "Coding time totals over the stored days",
      description:
        "Computed from THIS database, not from WakaTime, so the figures " +
        "survive the provider's retention window. `lifetime` is WakaTime's own " +
        "all-time total for cross-checking; `stored` is what this API can " +
        "actually itemise and will keep forever.\n\n" +
        "Coding duration is time an editor reported activity. It is NOT a " +
        "measure of productivity, output or effort, and nothing here should be " +
        "read as one: thinking, reviewing, pairing and debugging on paper all " +
        "register as zero.",
      security: [{ bearerAuth: [] }],
      middleware: [requireScope("read:wakatime")] as const,
      request: { query: DateRange },
      responses: {
        200: {
          content: {
            "application/json": {
              schema: envelope(
                z.object({
                  stored: z.object({
                    // Nullable: with nothing synced there is no measurement,
                    // and 0 seconds would read as "measured no coding"
                    // (requirement 4).
                    total: DurationSchema.nullable(),
                    daysWithData: z.number().int().nullable(),
                    daysWithZeroActivity: z.number().int().nullable(),
                    dailyAverageOverDaysWithData: DurationSchema.nullable(),
                    bestDay: z
                      .object({ date: z.string(), duration: DurationSchema })
                      .nullable(),
                    earliestDate: z.string().nullable(),
                    latestDate: z.string().nullable(),
                  }),
                  lifetime: z.object({
                    source: z.string(),
                    total: DurationSchema.nullable(),
                    dailyAverage: DurationSchema.nullable(),
                  }),
                  topLanguages: z.array(BreakdownRowSchema),
                  topEditors: z.array(BreakdownRowSchema),
                  topOperatingSystems: z.array(BreakdownRowSchema),
                  topCategories: z.array(BreakdownRowSchema),
                  topProjects: z.array(BreakdownRowSchema),
                  projectsWithheldReason: z.string().nullable(),
                  dimensionsAreAdditive: z.literal(false),
                  notAProductivityMetric: z.string(),
                  completeness: z.object({
                    status: z.string(),
                    reason: z.string().nullable(),
                  }),
                }),
              ),
            },
          },
          description: "Stats",
        },
        ...AUTH_RESPONSES,
      },
    }),
    async (c) => {
      const query = c.req.valid("query");
      const apiKey = c.get("apiKey");
      const maySeeProjects =
        apiKey !== null && hasScope(apiKey.scopes, "read:wakatime:projects");

      const summaries = await daysIn(query);
      const totalSeconds = summaries.reduce((sum, row) => sum + row.totalSeconds, 0);
      // A day with 0 seconds is a MEASURED zero and is counted separately from
      // a day we hold no row for, which is simply unknown (requirement 4).
      const withData = summaries.filter((row) => row.totalSeconds > 0);
      const zeroDays = summaries.length - withData.length;
      const best = withData.reduce<(typeof summaries)[number] | null>(
        (top, row) => (top === null || row.totalSeconds > top.totalSeconds ? row : top),
        null,
      );

      const [languages, editors, operatingSystems, categories, projects] = await Promise.all([
        aggregateDimension("LANGUAGE", query),
        aggregateDimension("EDITOR", query),
        aggregateDimension("OPERATING_SYSTEM", query),
        aggregateDimension("CATEGORY", query),
        maySeeProjects
          ? aggregateDimension("PROJECT", query)
          : Promise.resolve({ rows: [], totalSeconds: 0, dayCount: 0 }),
      ]);

      const snapshots = await deps.prisma.metricSnapshot.findMany({
        where: {
          provider: "WAKATIME",
          metricKey: {
            in: ["wakatime.all_time.seconds", "wakatime.all_time.daily_average_seconds"],
          },
        },
        orderBy: { periodStart: "desc" },
      });
      const latest = (key: string): number | null => {
        const row = snapshots.find((snapshot) => snapshot.metricKey === key);
        return row === undefined ? null : Number(row.value);
      };
      const lifetimeSeconds = latest("wakatime.all_time.seconds");
      const lifetimeAverage = latest("wakatime.all_time.daily_average_seconds");

      const context = await providerContext(deps, "WAKATIME", "daily_summaries");
      const completeness = await resolveProviderCompleteness(
        deps,
        "WAKATIME",
        context,
        summaries.length,
        {
          ...(query.from !== undefined ? { from: query.from as LocalDate } : {}),
          ...(query.to !== undefined ? { to: query.to as LocalDate } : {}),
        },
      );

      const dates = summaries.map((row) => dbDateToLocalDate(row.date)).sort();
      // Resolved from coverage rather than from configuration (D23), so a
      // token removed from .env does not discard data already synced.
      const unsynced =
        completeness.status === "NEVER_SYNCED" || completeness.status === "NOT_CONFIGURED";

      return c.json(
        {
          data: {
            stored: {
              total: unsynced ? null : humanizeSeconds(totalSeconds),
              daysWithData: unsynced ? null : withData.length,
              daysWithZeroActivity: unsynced ? null : zeroDays,
              // Averaged over days with activity, not over calendar days: the
              // two answer different questions and mixing them is how a
              // "daily average" quietly becomes meaningless.
              dailyAverageOverDaysWithData: unsynced
                ? null
                : humanizeSeconds(
                    withData.length === 0 ? 0 : totalSeconds / withData.length,
                  ),
              bestDay:
                best === null
                  ? null
                  : {
                      date: dbDateToLocalDate(best.date),
                      duration: humanizeSeconds(best.totalSeconds),
                    },
              earliestDate: dates[0] ?? null,
              latestDate: dates[dates.length - 1] ?? null,
            },
            lifetime: {
              source:
                "WakaTime all_time_since_today - the provider's own total, kept " +
                "for cross-checking what this database holds",
              total: lifetimeSeconds === null ? null : humanizeSeconds(lifetimeSeconds),
              dailyAverage:
                lifetimeAverage === null ? null : humanizeSeconds(lifetimeAverage),
            },
            topLanguages: languages.rows.slice(0, 10),
            topEditors: editors.rows.slice(0, 10),
            topOperatingSystems: operatingSystems.rows.slice(0, 10),
            topCategories: categories.rows.slice(0, 10),
            topProjects: projects.rows.slice(0, 10),
            projectsWithheldReason: maySeeProjects ? null : PROJECTS_WITHHELD,
            dimensionsAreAdditive: false as const,
            notAProductivityMetric:
              "Coding duration is time an editor reported activity. It is not a " +
              "measure of productivity, output or effort.",
            completeness: { status: completeness.status, reason: completeness.reason },
          },
          meta: buildMeta(c, deps, {
            freshness: context.freshness,
            definitions: ["coding.seconds"],
          }),
        },
        200,
      );
    },
  );

  // -------------------------------------------------------------------------
  // GET /wakatime/daily
  // -------------------------------------------------------------------------
  app.openapi(
    createRoute({
      method: "get",
      path: "/wakatime/daily",
      tags: ["WakaTime"],
      summary: "One revisable record per local day",
      description:
        "`isFinalized: false` means this adapter will still re-read the day " +
        "and the number may move: WakaTime accepts late heartbeats, so today " +
        "grows all day and recent days can gain time retroactively. " +
        "`revisionCount` and `previousSeconds` make a figure that has already " +
        "changed visible rather than silent.\n\n" +
        "A day present with `seconds: 0` is a MEASURED zero - the owner did " +
        "not code. A day absent from this list is unknown, not zero.",
      security: [{ bearerAuth: [] }],
      middleware: [requireScope("read:wakatime")] as const,
      request: {
        query: DateRange.extend({
          limit: z.coerce.number().int().min(1).max(400).default(90).optional(),
        }),
      },
      responses: {
        200: {
          content: {
            "application/json": {
              schema: envelope(
                z.object({
                  days: z.array(
                    z.object({
                      date: z.string(),
                      duration: DurationSchema,
                      isFinalized: z.boolean(),
                      revisionCount: z.number().int(),
                      previousSeconds: z.number().int().nullable(),
                      providerTimezone: z.string().nullable(),
                      rangeStart: z.string().nullable(),
                      rangeEnd: z.string().nullable(),
                      syncedAt: z.string(),
                    }),
                  ),
                  totals: z.object({
                    daysReturned: z.number().int(),
                    daysWithZeroActivity: z.number().int(),
                    total: DurationSchema,
                  }),
                  absentDatesAreUnknownNotZero: z.literal(true),
                  completeness: z.object({
                    status: z.string(),
                    reason: z.string().nullable(),
                    missingRanges: z.array(z.object({ from: z.string(), to: z.string() })),
                  }),
                }),
              ),
            },
          },
          description: "Daily summaries",
        },
        ...AUTH_RESPONSES,
      },
    }),
    async (c) => {
      const query = c.req.valid("query");
      const all = await daysIn(query);
      const days = all.slice(0, query.limit ?? 90);

      const context = await providerContext(deps, "WAKATIME", "daily_summaries");
      const completeness = await resolveProviderCompleteness(
        deps,
        "WAKATIME",
        context,
        all.length,
        {
          ...(query.from !== undefined ? { from: query.from as LocalDate } : {}),
          ...(query.to !== undefined ? { to: query.to as LocalDate } : {}),
        },
      );

      return c.json(
        {
          data: {
            days: days.map((row) => ({
              date: dbDateToLocalDate(row.date),
              duration: humanizeSeconds(row.totalSeconds),
              isFinalized: row.isFinalized,
              revisionCount: row.revisionCount,
              previousSeconds: row.previousTotalSeconds,
              providerTimezone: row.providerTimezone,
              rangeStart: row.rangeStart?.toISOString() ?? null,
              rangeEnd: row.rangeEnd?.toISOString() ?? null,
              syncedAt: row.syncedAt.toISOString(),
            })),
            totals: {
              daysReturned: days.length,
              daysWithZeroActivity: days.filter((row) => row.totalSeconds === 0).length,
              total: humanizeSeconds(days.reduce((sum, row) => sum + row.totalSeconds, 0)),
            },
            absentDatesAreUnknownNotZero: true as const,
            completeness: {
              status: completeness.status,
              reason: completeness.reason,
              missingRanges: completeness.missingRanges.map((range) => ({
                from: range.from,
                to: range.to,
              })),
            },
          },
          meta: buildMeta(c, deps, {
            freshness: context.freshness,
            definitions: ["coding.seconds"],
          }),
        },
        200,
      );
    },
  );

  // -------------------------------------------------------------------------
  // The five breakdown dimensions
  // -------------------------------------------------------------------------
  breakdownRoute("/wakatime/languages", "LANGUAGE", "Coding time by language");
  breakdownRoute("/wakatime/editors", "EDITOR", "Coding time by editor");
  breakdownRoute(
    "/wakatime/operating-systems",
    "OPERATING_SYSTEM",
    "Coding time by operating system",
  );
  breakdownRoute("/wakatime/categories", "CATEGORY", "Coding time by category");
  // Restricted: project names are the sensitive dimension (requirement 8).
  breakdownRoute("/wakatime/projects", "PROJECT", "Coding time by project", {
    restricted: true,
  });

  return app;
}
