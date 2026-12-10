/**
 * Analytics endpoints: streaks, consolidated summary, trends, comparison.
 *
 * Authorization is resolved before any aggregation runs, exactly as in
 * activity.ts: every number here is computed over the row set the key may see,
 * and `data.visibility` states which set that was.
 */
import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { buildDaySeries, MEASURES, measuresForProvider } from "../../analytics/day-series.ts";
import { computeStreak, type StreakReport } from "../../analytics/streaks.ts";
import {
  codeforcesSummary,
  githubSummary,
  leetcodeSummary,
  providerFreshnessList,
  wakatimeSummary,
} from "../../analytics/summary.ts";
import {
  bucketSeries,
  compareBuckets,
  previousComparablePeriod,
  toBucket,
  type Granularity,
} from "../../analytics/trends.ts";
import { queryTimeline } from "../../analytics/timeline.ts";
import {
  describeVisibility,
  isBlind,
  resolveVisibility,
  type Visibility,
} from "../../analytics/visibility.ts";
import { errors } from "../../lib/errors.ts";
import {
  addLocalDays,
  diffLocalDays,
  endOfLocalMonth,
  endOfLocalWeek,
  startOfLocalMonth,
  startOfLocalWeek,
  startOfLocalYear,
  todayLocalDate,
  type LocalDate,
} from "../../lib/time.ts";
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

/** Bound on how much history any analytics query will scan. */
const MAX_ANALYTICS_DAYS = 1100;

const VisibilitySchema = z.object({
  providers: z.array(z.string()),
  includesPrivateActivity: z.boolean(),
  includesProjectNames: z.boolean(),
  scope: z.string(),
  note: z.string(),
});

const SpanSchema = z.object({
  length: z.number().int(),
  from: z.string().nullable(),
  to: z.string().nullable(),
  exact: z.boolean(),
  isLowerBound: z.boolean(),
  uncertainty: z.string().nullable(),
});

const StreakSchema = z.object({
  scope: z.string(),
  label: z.string(),
  current: SpanSchema.extend({
    includesToday: z.boolean(),
    todayNote: z.string().nullable(),
  }),
  longest: SpanSchema,
  activeDays: z.object({
    thisWeek: z.number().int(),
    thisMonth: z.number().int(),
    thisYear: z.number().int(),
    inObservedWindow: z.number().int(),
    unknownDaysInWindow: z.number().int(),
    note: z.string(),
  }),
  window: z.object({
    from: z.string(),
    to: z.string(),
    observedFrom: z.string().nullable(),
    observedTo: z.string().nullable(),
  }),
  limitations: z.array(z.string()),
  absenceCaveats: z.array(z.string()),
});

const MeasureCoverageSchema = z.object({
  elapsedDays: z.number().int(),
  citableDays: z.number().int(),
  uncitableDays: z.number().int(),
  complete: z.boolean(),
});

const ChangeSchema = z.object({
  key: z.string(),
  unit: z.string(),
  current: z.number().openapi({
    description:
      "Observed sum for the current period. A lower bound when coverage is incomplete.",
  }),
  previous: z.number(),
  observedDelta: z.number().openapi({
    description:
      "Difference between what was OBSERVED in each period. Always present, and a "
      + "difference of two lower bounds when coverage is partial.",
  }),
  exactDelta: z.number().nullable().openapi({
    description:
      "The change in the real quantity. Non-null only when BOTH periods are "
      + "exhaustively covered for THIS metric.",
  }),
  percentage: z.number().nullable().openapi({
    description: "Derived from exactDelta alone, and null for a zero baseline.",
  }),
  kind: z.enum([
    "EXACT",
    "EXACT_UNDEFINED_PERCENTAGE",
    "OBSERVED_ONLY_INCOMPLETE_COVERAGE",
  ]),
  coverage: z.object({ current: MeasureCoverageSchema, previous: MeasureCoverageSchema }),
  note: z.string().nullable(),
});

const BucketSchema = z.object({
  label: z.string(),
  from: z.string(),
  to: z.string(),
  measures: z.record(z.string(), z.number()),
  coverage: z.record(z.string(), MeasureCoverageSchema).openapi({
    description:
      "Per-METRIC completeness over this bucket's elapsed days. One metric being "
      + "incomplete says nothing about the others.",
  }),
  activeDays: z.number().int(),
  unknownDays: z.number().int(),
  verifiedZeroDays: z.number().int(),
  futureDays: z.number().int(),
  hasUnknownCoverage: z.boolean(),
  isPartial: z.boolean(),
});

export function analyticsRoutes(deps: AppDeps): OpenAPIHono<AppEnv> {
  const app = new OpenAPIHono<AppEnv>();

  const nowOf = (): Date => deps.now?.() ?? new Date();
  const today = (): LocalDate => todayLocalDate(deps.env.APP_TIMEZONE, nowOf());

  function visibilityOf(c: { get: (key: "apiKey") => { scopes: string[] } | null }): Visibility {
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

  /** The series every endpoint here is built from. */
  async function series(visibility: Visibility, from: LocalDate, to: LocalDate) {
    const span = diffLocalDays(from, to) + 1;
    if (span <= 0) throw errors.badRequest("`from` must not be after `to`.");
    if (span > MAX_ANALYTICS_DAYS) {
      throw errors.badRequest(
        `The requested range spans ${span} days; the maximum is ${MAX_ANALYTICS_DAYS}.`,
      );
    }
    return buildDaySeries(
      deps.prisma,
      visibility,
      { from, to },
      deps.env.APP_TIMEZONE,
      nowOf(),
    );
  }

  /**
   * The widest range worth scanning for streaks: the earliest date any visible
   * capability covers, bounded by MAX_ANALYTICS_DAYS.
   *
   * Scanning from a fixed "beginning of time" would be both slow and
   * meaningless - every day before the first sweep is UNKNOWN by definition.
   */
  async function observedWindow(visibility: Visibility): Promise<{ from: LocalDate; to: LocalDate }> {
    const rows = await deps.prisma.providerCoverage.findMany({
      where: { provider: { in: [...visibility.providers] } },
      select: { earliestSyncedDate: true, sweptFrom: true },
    });
    const candidates: string[] = [];
    for (const row of rows) {
      if (row.earliestSyncedDate !== null) {
        candidates.push(row.earliestSyncedDate.toISOString().slice(0, 10));
      }
      if (row.sweptFrom !== null) candidates.push(row.sweptFrom.toISOString().slice(0, 10));
    }
    candidates.sort();
    const to = today();
    const earliest = candidates[0];
    const floor = addLocalDays(to, -(MAX_ANALYTICS_DAYS - 1));
    // One day BEFORE the earliest coverage, so the day a streak walk stops at
    // is present in the series and resolves to UNKNOWN. Without it the walk
    // falls off the end of the array and reports the vaguer "the series begins
    // here" uncertainty instead of naming the unclassifiable day.
    const start = earliest === undefined ? floor : addLocalDays(earliest as LocalDate, -1);
    const from = diffLocalDays(floor, start) < 0 ? floor : start;
    return { from, to };
  }

  // -------------------------------------------------------------------------
  // GET /analytics/streaks
  // -------------------------------------------------------------------------
  app.openapi(
    createRoute({
      method: "get",
      path: "/analytics/streaks",
      tags: ["Analytics"],
      summary: "Activity streaks, with uncertainty reported rather than hidden",
      description:
        "Three rules govern every figure here.\n\n" +
        "**Positive evidence extends a streak.** A known qualifying activity " +
        "makes a day active however incomplete the other providers are: " +
        "seeing a commit cannot be undone by not seeing a LeetCode " +
        "submission.\n\n" +
        "**An unknown day does not break a streak, but it ends certainty.** " +
        "It is not inactivity. A streak running into one is reported as a " +
        "lower bound with `exact: false` - never silently truncated (which " +
        "under-reports) and never silently bridged (which invents " +
        "activity).\n\n" +
        "**Only a verified zero breaks a streak.** Every contributing measure " +
        "must cover the day AND be able to prove absence. LeetCode can never " +
        "prove absence - its 20-entry window means a day with nothing stored " +
        "may simply have lost its submissions - so LeetCode alone can never " +
        "end a streak.\n\n" +
        "Today never breaks a streak: the day is not over, so 'no activity " +
        "yet' is not 'no activity'. And `longest` is the longest OBSERVED run, " +
        "never a lifetime record - historical coverage is incomplete, and a " +
        "lifetime claim from partial history would be the most misleading " +
        "number this API could produce.",
      security: [{ bearerAuth: [] }],
      middleware: [requireAnyProviderScope()] as const,
      responses: {
        200: {
          content: {
            "application/json": {
              schema: envelope(
                z.object({
                  unified: StreakSchema,
                  perProvider: z.array(StreakSchema),
                  asOf: z.object({ date: z.string(), timezone: z.string() }),
                  visibility: VisibilitySchema,
                }),
              ),
            },
          },
          description: "Streaks",
        },
        ...AUTH_RESPONSES,
      },
    }),
    async (c) => {
      const visibility = visibilityOf(c);
      const window = await observedWindow(visibility);
      const built = await series(visibility, window.from, window.to);
      const date = today();

      const common = {
        series: built,
        weekStart: startOfLocalWeek(date),
        monthStart: startOfLocalMonth(date),
        yearStart: startOfLocalYear(date),
      };

      const unified: StreakReport = computeStreak({
        ...common,
        scope: "unified",
        label: "Any qualifying activity across every visible provider",
      });

      const perProvider: StreakReport[] = [];
      for (const provider of visibility.providers) {
        const keys = measuresForProvider(provider).map((measure) => measure.key);
        if (keys.length === 0) continue;
        perProvider.push(
          computeStreak({
            ...common,
            scope: provider.toLowerCase(),
            label:
              provider === "GITHUB"
                ? "Commits, pull requests or issues in synced repositories"
                : provider === "CODEFORCES"
                  ? "Codeforces submissions or contest entries"
                  : provider === "LEETCODE"
                    ? "LeetCode observed accepted submissions or contest entries"
                    : "Editor-tracked coding time",
            measureKeys: keys,
          }),
        );
      }

      return c.json(
        {
          data: {
            unified,
            perProvider,
            asOf: { date, timezone: deps.env.APP_TIMEZONE },
            visibility: describeVisibility(visibility),
          },
          meta: buildMeta(c, deps, { definitions: ["activity.qualifying"] }),
        },
        200,
      );
    },
  );

  // -------------------------------------------------------------------------
  // GET /summary and GET /analytics/overview (same payload, two names)
  // -------------------------------------------------------------------------
  const SummarySchema = z.object({
    profile: z.object({
      displayName: z.string().nullable(),
      timezone: z.string(),
      handles: z.record(z.string(), z.string().nullable()),
    }),
    github: z.unknown().nullable(),
    codeforces: z.unknown().nullable(),
    leetcode: z.unknown().nullable(),
    wakatime: z.unknown().nullable(),
    platformSpecificSolves: z.object({
      total: z.number().int().nullable(),
      byPlatform: z.record(z.string(), z.number().int().nullable()),
      caveat: z.string(),
    }),
    ratings: z.object({
      byPlatform: z.record(
        z.string(),
        z.object({
          current: z.number().nullable(),
          peak: z.number().nullable(),
          peakOnDate: z.string().nullable(),
          scale: z.string(),
        }),
      ),
      caveat: z.string(),
    }),
    contests: z.object({
      totalEntered: z.number().int(),
      byPlatform: z.record(z.string(), z.number().int()),
    }),
    recentActivity: z.array(
      z.object({
        provider: z.string(),
        type: z.string(),
        title: z.string(),
        localDate: z.string(),
        occurredAt: z.string().nullable(),
      }),
    ),
    streaks: z.object({
      currentUnified: z.number().int(),
      currentIsLowerBound: z.boolean(),
      longestObserved: z.number().int(),
      longestIsLowerBound: z.boolean(),
      activeDaysThisWeek: z.number().int(),
      activeDaysThisMonth: z.number().int(),
      activeDaysThisYear: z.number().int(),
    }),
    providerFreshness: z.array(
      z.object({
        provider: z.string(),
        lastSuccessfulSyncAt: z.string().nullable(),
        state: z.string(),
        coverage: z.array(
          z.object({
            capability: z.string(),
            kind: z.string(),
            observedFrom: z.string().nullable(),
            observedTo: z.string().nullable(),
            sweptFrom: z.string().nullable(),
            sweptTo: z.string().nullable(),
            limitations: z.array(z.string()),
          }),
        ),
      }),
    ),
    noProductivityScore: z.string(),
    visibility: VisibilitySchema,
  });

  async function buildSummary(visibility: Visibility) {
    const date = today();
    const window = await observedWindow(visibility);

    const [profile, gh, cf, lc, wk, freshness, built, recent] = await Promise.all([
      deps.prisma.profile.findUnique({ where: { id: 1 } }),
      githubSummary(deps.prisma, visibility),
      codeforcesSummary(deps.prisma, visibility),
      leetcodeSummary(deps.prisma, visibility),
      wakatimeSummary(deps.prisma, visibility),
      providerFreshnessList(deps.prisma, visibility),
      series(visibility, window.from, window.to),
      queryTimeline(deps.prisma, visibility, { limit: 10 }),
    ]);

    const streak = computeStreak({
      series: built,
      scope: "unified",
      label: "Any qualifying activity",
      weekStart: startOfLocalWeek(date),
      monthStart: startOfLocalMonth(date),
      yearStart: startOfLocalYear(date),
    });

    const integrations = await deps.prisma.integration.findMany({
      where: { provider: { in: [...visibility.providers] } },
      select: { provider: true, externalUsername: true },
    });

    const solvesByPlatform: Record<string, number | null> = {};
    if (cf !== null) solvesByPlatform["CODEFORCES"] = cf.lifetimeReported.solvedUnique;
    if (lc !== null) solvesByPlatform["LEETCODE"] = lc.lifetimeReported.solvedUnique;
    const knownSolves = Object.values(solvesByPlatform).filter(
      (value): value is number => value !== null,
    );

    const ratings: Record<
      string,
      { current: number | null; peak: number | null; peakOnDate: string | null; scale: string }
    > = {};
    if (cf !== null) ratings["CODEFORCES"] = cf.rating;
    if (lc !== null) ratings["LEETCODE"] = lc.rating;

    const contestsByPlatform: Record<string, number> = {};
    if (cf !== null) contestsByPlatform["CODEFORCES"] = cf.rating.contestsEntered;
    if (lc !== null) contestsByPlatform["LEETCODE"] = lc.rating.contestsEntered;

    return {
      profile: {
        displayName: profile?.displayName ?? null,
        timezone: deps.env.APP_TIMEZONE,
        handles: Object.fromEntries(
          integrations.map((row) => [row.provider, row.externalUsername]),
        ),
      },
      github: gh,
      codeforces: cf,
      leetcode: lc,
      wakatime: wk,
      platformSpecificSolves: {
        total: knownSolves.length === 0 ? null : knownSolves.reduce((a, b) => a + b, 0),
        byPlatform: solvesByPlatform,
        caveat:
          "PLATFORM-SPECIFIC solves, summed across platforms. This is NOT a " +
          "count of distinct problems: a LeetCode problem and a Codeforces " +
          "problem are different rows by construction and no cross-platform " +
          "identity exists to deduplicate against. 229 + 118 = 347 " +
          "platform-specific solves, not 347 distinct problems.",
      },
      ratings: {
        byPlatform: ratings,
        caveat:
          "Ratings are NEVER combined. Codeforces and LeetCode use different " +
          "scales, populations, formulas and volatility, so an average or a " +
          "single 'primary' rating would mean nothing. Peaks come from the " +
          "stored snapshot series, not from reconstructing history out of " +
          "event rows.",
      },
      contests: {
        totalEntered: Object.values(contestsByPlatform).reduce((a, b) => a + b, 0),
        byPlatform: contestsByPlatform,
      },
      recentActivity: recent.entries.map((entry) => ({
        provider: entry.provider,
        type: entry.type,
        title: entry.title,
        localDate: entry.localDate,
        occurredAt: entry.occurredAt,
      })),
      streaks: {
        currentUnified: streak.current.length,
        currentIsLowerBound: streak.current.isLowerBound,
        longestObserved: streak.longest.length,
        longestIsLowerBound: streak.longest.isLowerBound,
        activeDaysThisWeek: streak.activeDays.thisWeek,
        activeDaysThisMonth: streak.activeDays.thisMonth,
        activeDaysThisYear: streak.activeDays.thisYear,
      },
      providerFreshness: freshness,
      noProductivityScore:
        "There is deliberately no single score here. Coding seconds, commits " +
        "and submissions have different units, and combining them produces a " +
        "number with no interpretation. The only cross-provider aggregate is " +
        "a count of ACTIVE DAYS, which is unit-free.",
      visibility: describeVisibility(visibility),
    };
  }

  for (const path of ["/summary", "/analytics/overview"] as const) {
    app.openapi(
      createRoute({
        method: "get",
        path,
        tags: ["Analytics"],
        summary: "Consolidated personal summary across every visible provider",
        description:
          "Every figure belongs to exactly one category, and they are never " +
          "mixed:\n\n" +
          "- **lifetimeReported** - what the provider says about the account. " +
          "Authoritative for that platform, no per-date claim.\n" +
          "- **locallyObserved** - what this database holds. A subset by " +
          "construction for LeetCode; for Codeforces the two coincide, and " +
          "the payload says so.\n" +
          "- **period** figures and **streaks** - scoped to dates.\n\n" +
          "Solved counts are summed as PLATFORM-SPECIFIC solves, never as " +
          "deduplicated distinct problems. Ratings are reported side by side " +
          "and never combined. There is no productivity score.\n\n" +
          "`/summary` and `/analytics/overview` return the same payload.",
        security: [{ bearerAuth: [] }],
        middleware: [requireAnyProviderScope()] as const,
        responses: {
          200: {
            content: { "application/json": { schema: envelope(SummarySchema) } },
            description: "Consolidated summary",
          },
          ...AUTH_RESPONSES,
        },
      }),
      async (c) => {
        const visibility = visibilityOf(c);
        return c.json(
          {
            data: await buildSummary(visibility),
            meta: buildMeta(c, deps, {
              definitions: ["problems.solved.unique", "coding.seconds", "activity.qualifying"],
            }),
          },
          200,
        );
      },
    );
  }

  // -------------------------------------------------------------------------
  // GET /analytics/trends
  // -------------------------------------------------------------------------
  app.openapi(
    createRoute({
      method: "get",
      path: "/analytics/trends",
      tags: ["Analytics"],
      summary: "Daily, weekly or monthly trends over a date range",
      description:
        "Weeks run Monday to Sunday in Asia/Kolkata. Each bucket reports its " +
        "measures with their own units, plus active, unknown, verified-zero " +
        "and future day counts - so a bucket containing unknown days is " +
        "visibly a lower bound rather than a measurement.\n\n" +
        "`isPartial` marks a bucket that has not finished. Historical lifetime " +
        "counters are never derived from event history here: a lifetime figure " +
        "comes only from the stored snapshot series.",
      security: [{ bearerAuth: [] }],
      middleware: [requireAnyProviderScope()] as const,
      request: {
        query: z.object({
          granularity: z.enum(["day", "week", "month"]).default("week").optional(),
          from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
          to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        }),
      },
      responses: {
        200: {
          content: {
            "application/json": {
              schema: envelope(
                z.object({
                  granularity: z.string(),
                  from: z.string(),
                  to: z.string(),
                  measures: z.array(
                    z.object({
                      key: z.string(),
                      unit: z.string(),
                      label: z.string(),
                      zeroMeans: z.string(),
                    }),
                  ),
                  buckets: z.array(BucketSchema),
                  weekDefinition: z.string(),
                  visibility: VisibilitySchema,
                }),
              ),
            },
          },
          description: "Trends",
        },
        400: { content: { "application/json": { schema: ErrorSchema } }, description: "Bad range" },
        ...AUTH_RESPONSES,
      },
    }),
    async (c) => {
      const visibility = visibilityOf(c);
      const query = c.req.valid("query");
      const granularity = (query.granularity ?? "week") as Granularity;
      const date = today();

      // Default windows chosen so each granularity returns a readable number
      // of buckets rather than hundreds.
      const defaultFrom =
        granularity === "day"
          ? addLocalDays(date, -29)
          : granularity === "week"
            ? startOfLocalWeek(addLocalDays(date, -77))
            : startOfLocalMonth(addLocalDays(date, -364));

      const from = (query.from ?? defaultFrom) as LocalDate;
      const to = (query.to ?? date) as LocalDate;
      const built = await series(visibility, from, to);

      const buckets = bucketSeries(built, granularity, (day) => {
        if (granularity === "day") return { key: day, from: day, to: day };
        if (granularity === "week") {
          const start = startOfLocalWeek(day);
          return { key: start, from: start, to: endOfLocalWeek(day) };
        }
        return {
          key: day.slice(0, 7),
          from: startOfLocalMonth(day),
          to: endOfLocalMonth(day),
        };
      });

      return c.json(
        {
          data: {
            granularity,
            from,
            to,
            measures: built.measures.map((measure) => ({
              key: measure.key,
              unit: measure.unit,
              label: measure.label,
              zeroMeans: measure.zeroMeans,
            })),
            buckets,
            weekDefinition: "Monday to Sunday, Asia/Kolkata (ISO-8601)",
            visibility: describeVisibility(visibility),
          },
          meta: buildMeta(c, deps),
        },
        200,
      );
    },
  );

  // -------------------------------------------------------------------------
  // GET /analytics/comparison
  // -------------------------------------------------------------------------
  app.openapi(
    createRoute({
      method: "get",
      path: "/analytics/comparison",
      tags: ["Analytics"],
      summary: "This period against the previous comparable one",
      description:
        "**Two deltas, not one.** `observedDelta` is the difference between " +
        "what was OBSERVED in each period and is always present. `exactDelta` " +
        "is the change in the real quantity and is non-null only when both " +
        "periods are exhaustively covered FOR THAT METRIC. `percentage` " +
        "derives from `exactDelta` alone.\n\n" +
        "**Completeness is assessed per metric.** LeetCode's 20-entry window " +
        "can never prove absence, but that says nothing about GitHub commits " +
        "over a fully swept window - so one response can carry EXACT changes " +
        "alongside observed-only ones, each with its own coverage day counts.\n\n" +
        "Kinds: `EXACT` (covered, baseline non-zero), " +
        "`EXACT_UNDEFINED_PERCENTAGE` (covered, baseline 0 - the delta is " +
        "exact, only the ratio is undefined; 0 to 5 is neither +500% nor " +
        "infinite), and `OBSERVED_ONLY_INCOMPLETE_COVERAGE`.\n\n" +
        "While the current period is still running the previous one is " +
        "truncated to the same number of ELAPSED days, so 10 days of December " +
        "meet 10 days of November rather than all 30. A completed period is " +
        "never truncated.",
      security: [{ bearerAuth: [] }],
      middleware: [requireAnyProviderScope()] as const,
      request: {
        query: z.object({
          period: z.enum(["week", "month", "year", "custom"]).default("week").optional(),
          from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
          to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        }),
      },
      responses: {
        200: {
          content: {
            "application/json": {
              schema: envelope(
                z.object({
                  period: z.string(),
                  current: z.object({
                    from: z.string(),
                    to: z.string(),
                    label: z.string(),
                    isPartial: z.boolean(),
                  }),
                  previous: z.object({
                    from: z.string(),
                    to: z.string(),
                    label: z.string(),
                    truncatedToElapsed: z.boolean(),
                    fullPeriod: z
                      .object({ from: z.string(), to: z.string() })
                      .nullable(),
                  }),
                  elapsedDays: z.number().int(),
                  changes: z.array(ChangeSchema),
                  activeDays: ChangeSchema,
                  comparisonNote: z.string(),
                  deltaSemantics: z.string(),
                  visibility: VisibilitySchema,
                }),
              ),
            },
          },
          description: "Comparison",
        },
        400: { content: { "application/json": { schema: ErrorSchema } }, description: "Bad range" },
        ...AUTH_RESPONSES,
      },
    }),
    async (c) => {
      const visibility = visibilityOf(c);
      const query = c.req.valid("query");
      const period = query.period ?? "week";
      const date = today();

      let current: { from: LocalDate; to: LocalDate; label: string };
      let wholePrevious: { from: LocalDate; to: LocalDate };

      if (period === "custom") {
        if (query.from === undefined || query.to === undefined) {
          throw errors.badRequest("`period=custom` needs both `from` and `to`.");
        }
        const from = query.from as LocalDate;
        const to = query.to as LocalDate;
        const length = diffLocalDays(from, to) + 1;
        if (length <= 0) throw errors.badRequest("`from` must not be after `to`.");
        current = { from, to, label: `${from}..${to}` };
        const previousTo = addLocalDays(from, -1);
        wholePrevious = { from: addLocalDays(previousTo, -(length - 1)), to: previousTo };
      } else if (period === "week") {
        const from = startOfLocalWeek(date);
        current = { from, to: endOfLocalWeek(date), label: `week of ${from}` };
        const previousStart = addLocalDays(from, -7);
        wholePrevious = { from: previousStart, to: addLocalDays(from, -1) };
      } else if (period === "month") {
        const from = startOfLocalMonth(date);
        current = { from, to: endOfLocalMonth(date), label: date.slice(0, 7) };
        const previousEnd = addLocalDays(from, -1);
        wholePrevious = { from: startOfLocalMonth(previousEnd), to: previousEnd };
      } else {
        const from = startOfLocalYear(date);
        current = { from, to: `${date.slice(0, 4)}-12-31` as LocalDate, label: date.slice(0, 4) };
        const previousYear = String(Number(date.slice(0, 4)) - 1);
        wholePrevious = {
          from: `${previousYear}-01-01` as LocalDate,
          to: `${previousYear}-12-31` as LocalDate,
        };
      }

      const previous = previousComparablePeriod(current, date, wholePrevious);

      // One series spanning both periods, so this is two bucket filters over a
      // single scan rather than two round trips.
      const built = await series(visibility, previous.from, current.to);
      const inRange = (from: LocalDate, to: LocalDate) =>
        built.days.filter(
          (day) => diffLocalDays(from, day.date) >= 0 && diffLocalDays(day.date, to) >= 0,
        );

      const result = compareBuckets(
        { measures: built.measures },
        toBucket(
          current.label,
          current.from,
          current.to,
          inRange(current.from, current.to),
          built.measures,
        ),
        toBucket(
          `${previous.from}..${previous.to}`,
          previous.from,
          previous.to,
          inRange(previous.from, previous.to),
          built.measures,
        ),
        {
          current: {
            ...current,
            isPartial: diffLocalDays(date, current.to) > 0,
          },
          previous: {
            from: previous.from,
            to: previous.to,
            label: `${previous.from}..${previous.to}`,
            truncated: previous.truncated,
          },
          wholePrevious: previous.truncated ? wholePrevious : null,
          elapsedDays: previous.elapsedDays,
        },
      );

      return c.json(
        {
          data: { period, ...result, visibility: describeVisibility(visibility) },
          meta: buildMeta(c, deps),
        },
        200,
      );
    },
  );

  return app;
}

/** Exported for the report builders in Milestone C. */
export { MEASURES };
