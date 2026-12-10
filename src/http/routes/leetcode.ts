/**
 * LeetCode read endpoints.
 *
 * The response shape here is doing real work: it keeps LIFETIME statistics and
 * LOCALLY OBSERVED submissions in separate, differently-named blocks so they
 * cannot be mistaken for each other.
 *
 *   lifetime          - what LeetCode reports about the account (229 solved)
 *   locallyObserved   - what we hold, from a 20-submission window
 *
 * Presenting the second as the first would understate a real achievement by an
 * order of magnitude, which is why `/leetcode/stats` labels both and states the
 * window limit inline.
 */
import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { dbDateToLocalDate, type LocalDate } from "../../lib/time.ts";
import { requireScope } from "../middleware/auth.ts";
import { buildMeta } from "../meta.ts";
import { providerContext, resolveProviderCompleteness } from "../provider-freshness.ts";
import { envelope, ErrorSchema } from "../schemas/common.ts";
import type { AppDeps, AppEnv } from "../types.ts";

const AUTH_RESPONSES = {
  401: { content: { "application/json": { schema: ErrorSchema } }, description: "No key" },
  403: { content: { "application/json": { schema: ErrorSchema } }, description: "No scope" },
} as const;

/** Latest value of each requested snapshot metric. */
async function latestSnapshots(
  deps: AppDeps,
  keys: readonly string[],
): Promise<Record<string, number | null>> {
  const rows = await deps.prisma.metricSnapshot.findMany({
    where: { provider: "LEETCODE", metricKey: { in: [...keys] } },
    orderBy: { periodStart: "desc" },
  });
  const out: Record<string, number | null> = {};
  for (const key of keys) {
    const row = rows.find((candidate) => candidate.metricKey === key);
    // Absent snapshot means never reported - null, not zero.
    out[key] = row === undefined ? null : Number(row.value);
  }
  return out;
}

export function leetcodeRoutes(deps: AppDeps): OpenAPIHono<AppEnv> {
  const app = new OpenAPIHono<AppEnv>();

  // -------------------------------------------------------------------------
  // GET /leetcode/profile
  // -------------------------------------------------------------------------
  app.openapi(
    createRoute({
      method: "get",
      path: "/leetcode/profile",
      tags: ["LeetCode"],
      summary: "Stored LeetCode profile",
      security: [{ bearerAuth: [] }],
      middleware: [requireScope("read:leetcode")] as const,
      responses: {
        200: {
          content: {
            "application/json": {
              schema: envelope(
                z.object({
                  username: z.string().nullable(),
                  realName: z.string().nullable(),
                  countryName: z.string().nullable(),
                  school: z.string().nullable(),
                  githubUrl: z.string().nullable(),
                  globalRanking: z.number().int().nullable(),
                  languages: z.array(z.string()),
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
        where: { provider: "LEETCODE" },
      });
      const settings = (integration?.settings ?? {}) as Record<string, unknown>;
      const snapshots = await latestSnapshots(deps, ["leetcode.ranking.global"]);
      const context = await providerContext(deps, "LEETCODE", "profile");

      return c.json(
        {
          data: {
            username: integration?.externalUsername ?? null,
            realName: (settings["realName"] as string | null) ?? null,
            countryName: (settings["countryName"] as string | null) ?? null,
            school: (settings["school"] as string | null) ?? null,
            githubUrl: (settings["githubUrl"] as string | null) ?? null,
            globalRanking: snapshots["leetcode.ranking.global"] ?? null,
            languages: Array.isArray(settings["languages"])
              ? (settings["languages"] as string[])
              : [],
          },
          meta: buildMeta(c, deps, { freshness: context.freshness }),
        },
        200,
      );
    },
  );

  // -------------------------------------------------------------------------
  // GET /leetcode/stats
  // -------------------------------------------------------------------------
  app.openapi(
    createRoute({
      method: "get",
      path: "/leetcode/stats",
      tags: ["LeetCode"],
      summary: "Lifetime statistics, kept separate from locally observed submissions",
      description:
        "`lifetime` is what LeetCode reports for the account and is the " +
        "authoritative solved count. `locallyObserved` is what this database " +
        "holds, built from a window of at most 20 recent ACCEPTED submissions - " +
        "it is necessarily a small subset and must NOT be read as a lifetime " +
        "figure. `acceptanceRate` is null unless a total-submission denominator " +
        "is available; it is never computed from accepted submissions alone.",
      security: [{ bearerAuth: [] }],
      middleware: [requireScope("read:leetcode")] as const,
      responses: {
        200: {
          content: {
            "application/json": {
              schema: envelope(
                z.object({
                  lifetime: z.object({
                    source: z.string(),
                    solvedUnique: z.number().int().nullable(),
                    easy: z.number().int().nullable(),
                    medium: z.number().int().nullable(),
                    hard: z.number().int().nullable(),
                    acceptedSubmissions: z.number().int().nullable(),
                    totalSubmissions: z.number().int().nullable(),
                    problemsAttempted: z.number().int().nullable(),
                    acceptanceRate: z.number().nullable(),
                    globalRanking: z.number().int().nullable(),
                  }),
                  locallyObserved: z.object({
                    source: z.string(),
                    acceptedSubmissions: z.number().int(),
                    distinctProblems: z.number().int(),
                    earliestObserved: z.string().nullable(),
                    latestObserved: z.string().nullable(),
                    acceptanceRate: z.number().nullable(),
                    caveat: z.string(),
                  }),
                  contest: z.object({
                    rating: z.number().nullable(),
                    globalRanking: z.number().int().nullable(),
                    attended: z.number().int().nullable(),
                    topPercentage: z.number().nullable(),
                  }),
                  completeness: z.object({
                    status: z.string(),
                    reason: z.string().nullable(),
                  }),
                }),
              ),
            },
          },
          description: "Statistics",
        },
        ...AUTH_RESPONSES,
      },
    }),
    async (c) => {
      const snapshots = await latestSnapshots(deps, [
        "leetcode.solved.unique",
        "leetcode.solved.easy",
        "leetcode.solved.medium",
        "leetcode.solved.hard",
        "leetcode.accepted.submissions",
        "leetcode.submissions.total",
        "leetcode.problems.attempted",
        "leetcode.acceptance_rate",
        "leetcode.ranking.global",
        "leetcode.contest.rating",
        "leetcode.contest.global_ranking",
        "leetcode.contest.attended",
        "leetcode.contest.top_percentage",
      ]);

      const [observedCount, distinctProblems, bounds] = await Promise.all([
        deps.prisma.problemSubmission.count({ where: { provider: "LEETCODE" } }),
        deps.prisma.problemSubmission.findMany({
          where: { provider: "LEETCODE", problemId: { not: null } },
          select: { problemId: true },
          distinct: ["problemId"],
        }),
        deps.prisma.problemSubmission.aggregate({
          where: { provider: "LEETCODE" },
          _min: { localDate: true },
          _max: { localDate: true },
        }),
      ]);

      const context = await providerContext(deps, "LEETCODE", "profile");
      // Resolved from coverage, not from whether credentials are present (D23):
      // a username removed from .env must not discard data already synced.
      const completeness = await resolveProviderCompleteness(
        deps,
        "LEETCODE",
        context,
        observedCount,
      );

      return c.json(
        {
          data: {
            lifetime: {
              source:
                "LeetCode submitStatsGlobal/submitStats - provider-reported, authoritative",
              solvedUnique: snapshots["leetcode.solved.unique"] ?? null,
              easy: snapshots["leetcode.solved.easy"] ?? null,
              medium: snapshots["leetcode.solved.medium"] ?? null,
              hard: snapshots["leetcode.solved.hard"] ?? null,
              acceptedSubmissions: snapshots["leetcode.accepted.submissions"] ?? null,
              totalSubmissions: snapshots["leetcode.submissions.total"] ?? null,
              problemsAttempted: snapshots["leetcode.problems.attempted"] ?? null,
              acceptanceRate: snapshots["leetcode.acceptance_rate"] ?? null,
              globalRanking: snapshots["leetcode.ranking.global"] ?? null,
            },
            locallyObserved: {
              source: "recentAcSubmissionList - at most 20 recent ACCEPTED submissions",
              acceptedSubmissions: observedCount,
              distinctProblems: distinctProblems.length,
              earliestObserved:
                bounds._min.localDate === null
                  ? null
                  : dbDateToLocalDate(bounds._min.localDate),
              latestObserved:
                bounds._max.localDate === null
                  ? null
                  : dbDateToLocalDate(bounds._max.localDate),
              // Only accepted submissions are observable here, so there is no
              // denominator. Dividing accepted by accepted would always be 1.
              acceptanceRate: null,
              caveat:
                "A subset, not a lifetime total. LeetCode exposes only the most " +
                "recent 20 accepted submissions and no rejected ones, so this " +
                "count grows forward from the first sync and can never be " +
                "backfilled. Use `lifetime.solvedUnique` for the real figure.",
            },
            contest: {
              // Null for a user who has never competed - never 0.
              rating: snapshots["leetcode.contest.rating"] ?? null,
              globalRanking: snapshots["leetcode.contest.global_ranking"] ?? null,
              attended: snapshots["leetcode.contest.attended"] ?? null,
              topPercentage: snapshots["leetcode.contest.top_percentage"] ?? null,
            },
            completeness: { status: completeness.status, reason: completeness.reason },
          },
          meta: buildMeta(c, deps, {
            freshness: context.freshness,
            definitions: ["leetcode.solved.unique", "leetcode.accepted.submissions"],
          }),
        },
        200,
      );
    },
  );

  // -------------------------------------------------------------------------
  // GET /leetcode/submissions
  // -------------------------------------------------------------------------
  app.openapi(
    createRoute({
      method: "get",
      path: "/leetcode/submissions",
      tags: ["LeetCode"],
      summary: "Locally observed accepted submissions",
      description:
        "ONLY what has passed through the 20-entry observation window since the " +
        "first sync. Not a submission history, and rejected submissions are not " +
        "available from LeetCode at all.",
      security: [{ bearerAuth: [] }],
      middleware: [requireScope("read:leetcode")] as const,
      request: {
        query: z.object({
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
                  submissions: z.array(
                    z.object({
                      id: z.string(),
                      problem: z.string().nullable(),
                      titleSlug: z.string().nullable(),
                      difficulty: z.string().nullable(),
                      submittedAt: z.string(),
                      localDate: z.string(),
                      url: z.string().nullable(),
                    }),
                  ),
                  pagination: z.object({
                    limit: z.number().int(),
                    nextCursor: z.string().nullable(),
                    hasMore: z.boolean(),
                  }),
                  completeness: z.object({
                    status: z.string(),
                    reason: z.string().nullable(),
                    isObservationWindow: z.boolean(),
                    note: z.string(),
                  }),
                }),
              ),
            },
          },
          description: "Observed submissions",
        },
        ...AUTH_RESPONSES,
      },
    }),
    async (c) => {
      const query = c.req.valid("query");
      const limit = query.limit ?? 50;

      const rows = await deps.prisma.problemSubmission.findMany({
        where: {
          provider: "LEETCODE",
          ...(query.from !== undefined || query.to !== undefined
            ? {
                localDate: {
                  ...(query.from !== undefined ? { gte: new Date(`${query.from}T00:00:00Z`) } : {}),
                  ...(query.to !== undefined ? { lte: new Date(`${query.to}T00:00:00Z`) } : {}),
                },
              }
            : {}),
          ...(query.cursor !== undefined ? { id: { gt: query.cursor } } : {}),
        },
        include: {
          problem: { select: { title: true, externalId: true, difficulty: true } },
        },
        orderBy: [{ submittedAt: "desc" }, { id: "asc" }],
        take: limit + 1,
      });

      const page = rows.slice(0, limit);
      const context = await providerContext(deps, "LEETCODE", "recent_submissions");
      const completeness = await resolveProviderCompleteness(
        deps,
        "LEETCODE",
        context,
        page.length,
        {
          // Validated by the route's regex above, so the branded cast is safe.
          ...(query.from !== undefined ? { from: query.from as LocalDate } : {}),
          ...(query.to !== undefined ? { to: query.to as LocalDate } : {}),
        },
      );

      return c.json(
        {
          data: {
            submissions: page.map((row) => ({
              id: row.externalId,
              problem: row.problem?.title ?? null,
              titleSlug: row.problem?.externalId ?? null,
              difficulty:
                row.problem?.difficulty === "UNKNOWN"
                  ? null
                  : (row.problem?.difficulty ?? null),
              submittedAt: row.submittedAt.toISOString(),
              localDate: dbDateToLocalDate(row.localDate),
              url: row.url,
            })),
            pagination: {
              limit,
              nextCursor: rows.length > limit ? (page[page.length - 1]?.id ?? null) : null,
              hasMore: rows.length > limit,
            },
            completeness: {
              // The shared vocabulary (OK / NO_ACTIVITY / PARTIAL / NEVER_SYNCED
              // / ...), so a consumer reads it the same way as every other
              // provider. `isObservationWindow` adds what is specific here.
              status: completeness.status,
              reason: completeness.reason,
              isObservationWindow: true,
              note:
                "LeetCode serves at most 20 recent accepted submissions with no " +
                "cursor or date filter. Anything older than that window at first " +
                "sync is permanently unavailable; see meta.freshness.coverage.limitations.",
            },
          },
          meta: buildMeta(c, deps, { freshness: context.freshness }),
        },
        200,
      );
    },
  );

  // -------------------------------------------------------------------------
  // GET /leetcode/topics
  // -------------------------------------------------------------------------
  app.openapi(
    createRoute({
      method: "get",
      path: "/leetcode/topics",
      tags: ["LeetCode"],
      summary: "Per-tag solved counts, as LeetCode reports them",
      description:
        "Provider-reported aggregates, NOT derived from the local submission " +
        "window. A problem carries several tags, so these do not partition the " +
        "solved total.",
      security: [{ bearerAuth: [] }],
      middleware: [requireScope("read:leetcode")] as const,
      responses: {
        200: {
          content: {
            "application/json": {
              schema: envelope(
                z.object({
                  topics: z.array(
                    z.object({
                      tag: z.string(),
                      slug: z.string(),
                      solved: z.number().int(),
                    }),
                  ),
                  source: z.string(),
                  note: z.string(),
                }),
              ),
            },
          },
          description: "Topics",
        },
        ...AUTH_RESPONSES,
      },
    }),
    async (c) => {
      // Topic counts live as snapshots keyed leetcode.topic.<slug>.solved.
      const rows = await deps.prisma.metricSnapshot.findMany({
        where: { provider: "LEETCODE", metricKey: { startsWith: "leetcode.topic." } },
        orderBy: { periodStart: "desc" },
      });
      const tags = await deps.prisma.tag.findMany({ where: { provider: "LEETCODE" } });
      const nameBySlug = new Map(tags.map((tag) => [tag.slug, tag.name]));

      const seen = new Set<string>();
      const topics: Array<{ tag: string; slug: string; solved: number }> = [];
      for (const row of rows) {
        const slug = row.metricKey.replace(/^leetcode\.topic\./, "").replace(/\.solved$/, "");
        if (seen.has(slug)) continue;
        seen.add(slug);
        topics.push({
          tag: nameBySlug.get(slug) ?? slug,
          slug,
          solved: Number(row.value),
        });
      }
      topics.sort((a, b) => b.solved - a.solved);

      const context = await providerContext(deps, "LEETCODE", "topics");
      return c.json(
        {
          data: {
            topics,
            source: "LeetCode tagProblemCounts - provider-reported aggregate",
            note:
              "One problem has several tags, so the sum of `solved` exceeds the " +
              "number of problems solved and is not a partition of it.",
          },
          meta: buildMeta(c, deps, {
            freshness: context.freshness,
            definitions: ["problems.topics.coverage"],
          }),
        },
        200,
      );
    },
  );

  // -------------------------------------------------------------------------
  // GET /leetcode/contests
  // -------------------------------------------------------------------------
  app.openapi(
    createRoute({
      method: "get",
      path: "/leetcode/contests",
      tags: ["LeetCode"],
      summary: "Contest participation and rating progression",
      description:
        "Rating and ranking are null for a user who has never entered a contest.",
      security: [{ bearerAuth: [] }],
      middleware: [requireScope("read:leetcode")] as const,
      responses: {
        200: {
          content: {
            "application/json": {
              schema: envelope(
                z.object({
                  current: z.object({
                    rating: z.number().nullable(),
                    globalRanking: z.number().int().nullable(),
                    attended: z.number().int().nullable(),
                    topPercentage: z.number().nullable(),
                  }),
                  contests: z.array(
                    z.object({
                      title: z.string(),
                      date: z.string(),
                      rating: z.number().nullable(),
                      rank: z.number().int().nullable(),
                      problemsSolved: z.number().int().nullable(),
                      totalProblems: z.number().int().nullable(),
                    }),
                  ),
                }),
              ),
            },
          },
          description: "Contests",
        },
        ...AUTH_RESPONSES,
      },
    }),
    async (c) => {
      const [participations, snapshots] = await Promise.all([
        deps.prisma.contestParticipation.findMany({
          where: { provider: "LEETCODE" },
          include: { contest: { select: { name: true } } },
          orderBy: { participatedAt: "asc" },
        }),
        latestSnapshots(deps, [
          "leetcode.contest.rating",
          "leetcode.contest.global_ranking",
          "leetcode.contest.attended",
          "leetcode.contest.top_percentage",
        ]),
      ]);

      const context = await providerContext(deps, "LEETCODE", "contests");
      return c.json(
        {
          data: {
            current: {
              rating: snapshots["leetcode.contest.rating"] ?? null,
              globalRanking: snapshots["leetcode.contest.global_ranking"] ?? null,
              attended: snapshots["leetcode.contest.attended"] ?? null,
              topPercentage: snapshots["leetcode.contest.top_percentage"] ?? null,
            },
            contests: participations.map((row) => ({
              title: row.contest.name,
              date: dbDateToLocalDate(row.localDate),
              // The exact fractional rating when we have it; the rounded
              // column value is the fallback for rows synced before it was
              // preserved, and for providers whose ratings are integers.
              rating:
                typeof (row.providerMetadata as { ratingExact?: unknown } | null)
                  ?.ratingExact === "number"
                  ? ((row.providerMetadata as { ratingExact: number }).ratingExact)
                  : row.newRating,
              rank: row.rank,
              problemsSolved: row.problemsSolved,
              totalProblems: row.totalProblems,
            })),
          },
          meta: buildMeta(c, deps, {
            freshness: context.freshness,
            definitions: ["contests.rating.current", "contests.rating.history"],
          }),
        },
        200,
      );
    },
  );

  return app;
}
