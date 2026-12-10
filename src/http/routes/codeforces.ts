/**
 * Codeforces read endpoints.
 *
 * Served from PostgreSQL only, like every other provider: the API keeps
 * answering when Codeforces is unreachable, and `meta.freshness` says how old
 * the answer is.
 *
 * Codeforces data is entirely public - there is no private/public split to
 * enforce here, unlike GitHub. The scope `read:codeforces` still gates it,
 * because it is the owner's personal data even when its source is public.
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

const DateRange = z.object({
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  limit: z.coerce.number().int().min(1).max(500).default(50).optional(),
  cursor: z.string().optional(),
});

const Pagination = z.object({
  limit: z.number().int(),
  nextCursor: z.string().nullable(),
  hasMore: z.boolean(),
});

export function codeforcesRoutes(deps: AppDeps): OpenAPIHono<AppEnv> {
  const app = new OpenAPIHono<AppEnv>();

  // -------------------------------------------------------------------------
  // GET /codeforces/profile
  // -------------------------------------------------------------------------
  app.openapi(
    createRoute({
      method: "get",
      path: "/codeforces/profile",
      tags: ["Codeforces"],
      summary: "Stored Codeforces profile",
      description:
        "Rating fields are null for an unrated user - never 0, which would " +
        "assert they competed and scored nothing.",
      security: [{ bearerAuth: [] }],
      middleware: [requireScope("read:codeforces")] as const,
      responses: {
        200: {
          content: {
            "application/json": {
              schema: envelope(
                z.object({
                  handle: z.string().nullable(),
                  displayName: z.string().nullable(),
                  country: z.string().nullable(),
                  organization: z.string().nullable(),
                  rank: z.string().nullable(),
                  maxRank: z.string().nullable(),
                  rating: z.number().int().nullable(),
                  maxRating: z.number().int().nullable(),
                  registeredAt: z.string().nullable(),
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
        where: { provider: "CODEFORCES" },
      });
      const settings = (integration?.settings ?? {}) as Record<string, string | null>;

      const snapshots = await deps.prisma.metricSnapshot.findMany({
        where: {
          provider: "CODEFORCES",
          metricKey: { in: ["codeforces.rating.current", "codeforces.rating.max"] },
        },
        orderBy: { periodStart: "desc" },
      });
      const latest = (key: string): number | null => {
        const row = snapshots.find((snapshot) => snapshot.metricKey === key);
        return row === undefined ? null : Number(row.value);
      };

      const context = await providerContext(deps, "CODEFORCES", "profile");
      return c.json(
        {
          data: {
            handle: integration?.externalUsername ?? null,
            displayName: settings["displayName"] ?? null,
            country: settings["country"] ?? null,
            organization: settings["organization"] ?? null,
            rank: settings["rank"] ?? null,
            maxRank: settings["maxRank"] ?? null,
            rating: latest("codeforces.rating.current"),
            maxRating: latest("codeforces.rating.max"),
            registeredAt: settings["registeredAt"] ?? null,
          },
          meta: buildMeta(c, deps, { freshness: context.freshness }),
        },
        200,
      );
    },
  );

  // -------------------------------------------------------------------------
  // GET /codeforces/stats
  // -------------------------------------------------------------------------
  app.openapi(
    createRoute({
      method: "get",
      path: "/codeforces/stats",
      tags: ["Codeforces"],
      summary: "Aggregate Codeforces statistics",
      description:
        "`solvedUnique` counts DISTINCT problems with an accepted submission; " +
        "`acceptedSubmissions` counts accepted submissions. Solving one problem " +
        "five times is 1 and 5 respectively - they are different metrics.",
      security: [{ bearerAuth: [] }],
      middleware: [requireScope("read:codeforces")] as const,
      responses: {
        200: {
          content: {
            "application/json": {
              schema: envelope(
                z.object({
                  solvedUnique: z.number().int().nullable(),
                  acceptedSubmissions: z.number().int().nullable(),
                  totalSubmissions: z.number().int().nullable(),
                  acceptanceRate: z.number().nullable(),
                  contestsParticipated: z.number().int(),
                  rating: z.object({
                    current: z.number().int().nullable(),
                    max: z.number().int().nullable(),
                  }),
                  byVerdict: z.array(z.object({ verdict: z.string(), count: z.number().int() })),
                  byLanguage: z.array(z.object({ language: z.string(), count: z.number().int() })),
                  byDifficulty: z.array(
                    z.object({ rating: z.number().int().nullable(), solved: z.number().int() }),
                  ),
                  completeness: z.object({ status: z.string(), reason: z.string().nullable() }),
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
      const [totalSubmissions, acceptedSubmissions, contests, verdicts, languages] =
        await Promise.all([
          deps.prisma.problemSubmission.count({ where: { provider: "CODEFORCES" } }),
          deps.prisma.problemSubmission.count({
            where: { provider: "CODEFORCES", isAccepted: true },
          }),
          deps.prisma.contestParticipation.count({ where: { provider: "CODEFORCES" } }),
          deps.prisma.problemSubmission.groupBy({
            by: ["verdict"],
            where: { provider: "CODEFORCES" },
            _count: { _all: true },
          }),
          deps.prisma.problemSubmission.groupBy({
            by: ["language"],
            where: { provider: "CODEFORCES" },
            _count: { _all: true },
          }),
        ]);

      // DISTINCT problems with an accepted submission - not a submission count.
      const solvedRows = await deps.prisma.problemSubmission.findMany({
        where: { provider: "CODEFORCES", isAccepted: true, problemId: { not: null } },
        select: { problemId: true },
        distinct: ["problemId"],
      });
      const solvedUnique = solvedRows.length;

      const difficulty = await deps.prisma.$queryRaw<
        Array<{ rating: number | null; solved: bigint }>
      >`
        SELECT p.rating_value AS rating, count(DISTINCT p.id) AS solved
        FROM problems p
        JOIN problem_submissions s ON s.problem_id = p.id
        WHERE p.provider = 'CODEFORCES' AND s.is_accepted = true
        GROUP BY p.rating_value
        ORDER BY p.rating_value NULLS LAST
      `;

      const snapshots = await deps.prisma.metricSnapshot.findMany({
        where: {
          provider: "CODEFORCES",
          metricKey: { in: ["codeforces.rating.current", "codeforces.rating.max"] },
        },
        orderBy: { periodStart: "desc" },
      });
      const latest = (key: string): number | null => {
        const row = snapshots.find((snapshot) => snapshot.metricKey === key);
        return row === undefined ? null : Number(row.value);
      };

      const context = await providerContext(deps, "CODEFORCES", "submissions");
      const completeness = await resolveProviderCompleteness(
        deps,
        "CODEFORCES",
        context,
        totalSubmissions,
      );
      const unsynced =
        completeness.status === "NEVER_SYNCED" || completeness.status === "NOT_CONFIGURED";

      return c.json(
        {
          data: {
            solvedUnique: unsynced ? null : solvedUnique,
            acceptedSubmissions: unsynced ? null : acceptedSubmissions,
            totalSubmissions: unsynced ? null : totalSubmissions,
            // Null rather than 0/0 when there is nothing to divide.
            acceptanceRate:
              unsynced || totalSubmissions === 0
                ? null
                : Math.round((acceptedSubmissions / totalSubmissions) * 10000) / 10000,
            contestsParticipated: contests,
            rating: {
              current: latest("codeforces.rating.current"),
              max: latest("codeforces.rating.max"),
            },
            byVerdict: verdicts
              .map((row) => ({ verdict: row.verdict, count: row._count._all }))
              .sort((a, b) => b.count - a.count),
            byLanguage: languages
              .map((row) => ({ language: row.language ?? "unknown", count: row._count._all }))
              .sort((a, b) => b.count - a.count),
            byDifficulty: difficulty.map((row) => ({
              rating: row.rating,
              solved: Number(row.solved),
            })),
            completeness: { status: completeness.status, reason: completeness.reason },
          },
          meta: buildMeta(c, deps, {
            freshness: context.freshness,
            definitions: ["problems.solved.unique", "problems.submissions.accepted"],
          }),
        },
        200,
      );
    },
  );

  // -------------------------------------------------------------------------
  // GET /codeforces/submissions
  // -------------------------------------------------------------------------
  app.openapi(
    createRoute({
      method: "get",
      path: "/codeforces/submissions",
      tags: ["Codeforces"],
      summary: "Submission history",
      security: [{ bearerAuth: [] }],
      middleware: [requireScope("read:codeforces")] as const,
      request: {
        query: DateRange.extend({
          verdict: z.string().optional(),
          acceptedOnly: z.enum(["true", "false"]).optional(),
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
                      problemId: z.string().nullable(),
                      verdict: z.string(),
                      rawVerdict: z.string(),
                      isAccepted: z.boolean(),
                      language: z.string().nullable(),
                      submittedAt: z.string(),
                      localDate: z.string(),
                      ratingValue: z.number().int().nullable(),
                      url: z.string().nullable(),
                    }),
                  ),
                  pagination: Pagination,
                }),
              ),
            },
          },
          description: "Submissions",
        },
        ...AUTH_RESPONSES,
      },
    }),
    async (c) => {
      const query = c.req.valid("query");
      const limit = query.limit ?? 50;

      const rows = await deps.prisma.problemSubmission.findMany({
        where: {
          provider: "CODEFORCES",
          ...(query.verdict !== undefined ? { rawVerdict: query.verdict } : {}),
          ...(query.acceptedOnly === "true" ? { isAccepted: true } : {}),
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
        include: { problem: { select: { title: true, externalId: true, ratingValue: true } } },
        orderBy: [{ submittedAt: "desc" }, { id: "asc" }],
        take: limit + 1,
      });

      const page = rows.slice(0, limit);
      const context = await providerContext(deps, "CODEFORCES", "submissions");

      return c.json(
        {
          data: {
            submissions: page.map((row) => ({
              id: row.externalId,
              problem: row.problem?.title ?? null,
              problemId: row.problem?.externalId ?? null,
              verdict: row.verdict,
              rawVerdict: row.rawVerdict,
              isAccepted: row.isAccepted,
              language: row.language,
              submittedAt: row.submittedAt.toISOString(),
              localDate: dbDateToLocalDate(row.localDate),
              ratingValue: row.problem?.ratingValue ?? null,
              url: row.url,
            })),
            pagination: {
              limit,
              nextCursor: rows.length > limit ? (page[page.length - 1]?.id ?? null) : null,
              hasMore: rows.length > limit,
            },
          },
          meta: buildMeta(c, deps, { freshness: context.freshness }),
        },
        200,
      );
    },
  );

  // -------------------------------------------------------------------------
  // GET /codeforces/contests and /codeforces/rating-history
  // -------------------------------------------------------------------------
  const ContestEntry = z.object({
    contestId: z.string(),
    name: z.string(),
    rank: z.number().int().nullable(),
    // Not `.int()`: the column is DECIMAL(10,3), shared with LeetCode, whose
    // ratings are fractional. Codeforces' own values are whole numbers and
    // serialise as such.
    oldRating: z.number().nullable(),
    newRating: z.number().nullable(),
    ratingChange: z.number().nullable(),
    participatedAt: z.string(),
    localDate: z.string(),
  });

  async function contestRows(): Promise<Array<z.infer<typeof ContestEntry>>> {
    const rows = await deps.prisma.contestParticipation.findMany({
      where: { provider: "CODEFORCES" },
      include: { contest: { select: { externalId: true, name: true } } },
      orderBy: { participatedAt: "asc" },
    });
    return rows.map((row) => ({
      contestId: row.contest.externalId,
      name: row.contest.name,
      rank: row.rank,
      // Prisma returns Decimal objects; Number() renders them as JSON numbers.
      oldRating: row.oldRating === null ? null : Number(row.oldRating),
      newRating: row.newRating === null ? null : Number(row.newRating),
      ratingChange: row.ratingChange === null ? null : Number(row.ratingChange),
      participatedAt: row.participatedAt.toISOString(),
      localDate: dbDateToLocalDate(row.localDate),
    }));
  }

  app.openapi(
    createRoute({
      method: "get",
      path: "/codeforces/contests",
      tags: ["Codeforces"],
      summary: "Contest participation history",
      security: [{ bearerAuth: [] }],
      middleware: [requireScope("read:codeforces")] as const,
      responses: {
        200: {
          content: {
            "application/json": {
              schema: envelope(
                z.object({ contests: z.array(ContestEntry), total: z.number().int() }),
              ),
            },
          },
          description: "Contests",
        },
        ...AUTH_RESPONSES,
      },
    }),
    async (c) => {
      const contests = await contestRows();
      const context = await providerContext(deps, "CODEFORCES", "contests");
      return c.json(
        {
          data: { contests: [...contests].reverse(), total: contests.length },
          meta: buildMeta(c, deps, { freshness: context.freshness }),
        },
        200,
      );
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/codeforces/rating-history",
      tags: ["Codeforces"],
      summary: "Rating progression over time",
      description:
        "Stored as historical records, not just a current value: each contest " +
        "keeps its own old/new rating, so the series needs no reconstruction.",
      security: [{ bearerAuth: [] }],
      middleware: [requireScope("read:codeforces")] as const,
      responses: {
        200: {
          content: {
            "application/json": {
              schema: envelope(
                z.object({
                  points: z.array(
                    z.object({
                      date: z.string(),
                      rating: z.number().int().nullable(),
                      change: z.number().int().nullable(),
                      contest: z.string(),
                    }),
                  ),
                  current: z.number().int().nullable(),
                  max: z.number().int().nullable(),
                  min: z.number().int().nullable(),
                }),
              ),
            },
          },
          description: "Rating history",
        },
        ...AUTH_RESPONSES,
      },
    }),
    async (c) => {
      const contests = await contestRows();
      const ratings = contests
        .map((entry) => entry.newRating)
        .filter((rating): rating is number => rating !== null);
      const context = await providerContext(deps, "CODEFORCES", "contests");

      return c.json(
        {
          data: {
            points: contests.map((entry) => ({
              date: entry.localDate,
              rating: entry.newRating,
              change: entry.ratingChange,
              contest: entry.name,
            })),
            // Null, not 0, when the user has never been rated.
            current: ratings.length === 0 ? null : (ratings[ratings.length - 1] ?? null),
            max: ratings.length === 0 ? null : Math.max(...ratings),
            min: ratings.length === 0 ? null : Math.min(...ratings),
          },
          meta: buildMeta(c, deps, {
            freshness: context.freshness,
            definitions: ["contests.rating.history"],
          }),
        },
        200,
      );
    },
  );

  // -------------------------------------------------------------------------
  // GET /codeforces/topics
  // -------------------------------------------------------------------------
  app.openapi(
    createRoute({
      method: "get",
      path: "/codeforces/topics",
      tags: ["Codeforces"],
      summary: "Topic (tag) coverage across solved problems",
      description:
        "A problem carries several tags, so these counts SUM TO MORE than the " +
        "total solved and are not a partition of it.",
      security: [{ bearerAuth: [] }],
      middleware: [requireScope("read:codeforces")] as const,
      responses: {
        200: {
          content: {
            "application/json": {
              schema: envelope(
                z.object({
                  topics: z.array(
                    z.object({
                      tag: z.string(),
                      solved: z.number().int(),
                      attempted: z.number().int(),
                    }),
                  ),
                  totalSolved: z.number().int(),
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
      const rows = await deps.prisma.$queryRaw<
        Array<{ tag: string; solved: bigint; attempted: bigint }>
      >`
        SELECT t.name AS tag,
               count(DISTINCT p.id) FILTER (WHERE s.is_accepted) AS solved,
               count(DISTINCT p.id) AS attempted
        FROM tags t
        JOIN problem_tags pt ON pt.tag_id = t.id
        JOIN problems p ON p.id = pt.problem_id
        JOIN problem_submissions s ON s.problem_id = p.id
        WHERE t.provider = 'CODEFORCES'
        GROUP BY t.name
        ORDER BY solved DESC, attempted DESC
      `;

      const solvedRows = await deps.prisma.problemSubmission.findMany({
        where: { provider: "CODEFORCES", isAccepted: true, problemId: { not: null } },
        select: { problemId: true },
        distinct: ["problemId"],
      });

      const context = await providerContext(deps, "CODEFORCES", "problem_metadata");
      return c.json(
        {
          data: {
            topics: rows.map((row) => ({
              tag: row.tag,
              solved: Number(row.solved),
              attempted: Number(row.attempted),
            })),
            totalSolved: solvedRows.length,
            note:
              "Tag counts overlap: one problem has several tags, so the sum of " +
              "`solved` exceeds `totalSolved` and is not a partition.",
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

  return app;
}

export type { LocalDate };
