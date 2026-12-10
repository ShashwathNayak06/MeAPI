/**
 * GitHub read endpoints.
 *
 * Every one of these queries PostgreSQL only - never GitHub. That is what
 * makes the API keep working when GitHub is down or the token has expired, and
 * it is why `meta.freshness` is mandatory on each response: a caller must be
 * able to tell how old the answer is.
 *
 * Private repositories are in scope for storage but are filtered out of any
 * response unless the caller holds `read:github:private`. The filter is the
 * indexed `isPrivate` column, applied in the query - not a post-hoc map.
 */
import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import type { Prisma } from "../../generated/prisma/client.ts";
import { resolveCompleteness, type GapState } from "../../lib/completeness.ts";
import { describeFreshness, type ProviderFreshness } from "../../lib/freshness.ts";
import { hasScope } from "../../lib/api-keys.ts";
import { dbDateToLocalDate, todayLocalDate, type LocalDate } from "../../lib/time.ts";
import { requireScope } from "../middleware/auth.ts";
import { buildMeta } from "../meta.ts";
import { envelope, ErrorSchema } from "../schemas/common.ts";
import type { AppDeps, AppEnv } from "../types.ts";

const DateRangeQuery = z.object({
  from: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional()
    .openapi({ description: "Inclusive start date, in the profile timezone (IST)." }),
  to: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional()
    .openapi({ description: "Inclusive end date, in the profile timezone (IST)." }),
  limit: z.coerce.number().int().min(1).max(200).default(50).optional(),
  cursor: z.string().optional().openapi({ description: "Opaque pagination cursor." }),
});

const PaginationSchema = z.object({
  limit: z.number().int(),
  nextCursor: z.string().nullable(),
  hasMore: z.boolean(),
});

/**
 * Builds the freshness block for one GitHub capability.
 *
 * Shared by every route here so no endpoint can accidentally omit it.
 */
async function githubFreshness(
  deps: AppDeps,
  capability: string,
): Promise<{ freshness: Record<string, ProviderFreshness>; gaps: GapState[] }> {
  const now = deps.now?.() ?? new Date();
  const [integration, coverage, gapRows] = await Promise.all([
    deps.prisma.integration.findUnique({ where: { provider: "GITHUB" } }),
    deps.prisma.providerCoverage.findUnique({
      where: { provider_capability: { provider: "GITHUB", capability } },
    }),
    deps.prisma.coverageGap.findMany({
      where: { provider: "GITHUB", capability, resolvedAt: null },
    }),
  ]);

  const configured =
    deps.env.GITHUB_USERNAME !== undefined && deps.env.GITHUB_TOKEN !== undefined;

  const freshness = describeFreshness(
    integration === null
      ? null
      : {
          enabled: integration.enabled,
          configured,
          lastSuccessfulSyncAt: integration.lastSuccessfulSyncAt,
          consecutiveFailures: integration.consecutiveFailures,
          backoffUntil: integration.backoffUntil,
          syncIntervalMinutes: integration.syncIntervalMinutes,
        },
    coverage === null
      ? null
      : {
          earliestSyncedDate:
            coverage.earliestSyncedDate === null
              ? null
              : dbDateToLocalDate(coverage.earliestSyncedDate),
          latestSyncedDate:
            coverage.latestSyncedDate === null
              ? null
              : dbDateToLocalDate(coverage.latestSyncedDate),
          backfillCompleted: coverage.backfillCompleted,
          historyLimitReason: coverage.historyLimitReason,
          limitations: parseLimitations(coverage.limitations),
        },
    now,
  );

  return {
    freshness: { github: freshness },
    gaps: gapRows.map((gap) => ({
      startDate: dbDateToLocalDate(gap.startDate),
      endDate: dbDateToLocalDate(gap.endDate),
      reason: gap.reason,
      detail: gap.detail,
    })),
  };
}

/**
 * Reads the JSONB limitations array defensively.
 *
 * It is written by sync runs and read by the API, so a malformed entry must
 * degrade to "no caveats shown" rather than break the endpoint.
 */
function parseLimitations(value: unknown): Array<{ code: string; detail: string }> {
  if (!Array.isArray(value)) return [];
  const out: Array<{ code: string; detail: string }> = [];
  for (const entry of value) {
    if (entry !== null && typeof entry === "object") {
      const record = entry as Record<string, unknown>;
      if (typeof record["code"] === "string" && typeof record["detail"] === "string") {
        out.push({ code: record["code"], detail: record["detail"] });
      }
    }
  }
  return out;
}

/** True when the caller may see private-repository data. */
function canSeePrivate(scopes: readonly string[]): boolean {
  return hasScope(scopes, "read:github:private");
}

export function githubRoutes(deps: AppDeps): OpenAPIHono<AppEnv> {
  const app = new OpenAPIHono<AppEnv>();

  // -------------------------------------------------------------------------
  // GET /github/profile
  // -------------------------------------------------------------------------
  const ProfileData = z.object({
    login: z.string().nullable(),
    accountCreatedAt: z.string().nullable(),
    followers: z.number().int().nullable(),
    following: z.number().int().nullable(),
    publicRepositories: z.number().int().nullable(),
  });

  app.openapi(
    createRoute({
      method: "get",
      path: "/github/profile",
      tags: ["GitHub"],
      summary: "Stored GitHub profile",
      description:
        "Served from PostgreSQL. Counters are the most recent captured " +
        "snapshot; null means never synced, not zero.",
      security: [{ bearerAuth: [] }],
      middleware: [requireScope("read:github")] as const,
      responses: {
        200: {
          content: { "application/json": { schema: envelope(ProfileData) } },
          description: "Profile",
        },
        401: { content: { "application/json": { schema: ErrorSchema } }, description: "No key" },
        403: { content: { "application/json": { schema: ErrorSchema } }, description: "No scope" },
      },
    }),
    async (c) => {
      const integration = await deps.prisma.integration.findUnique({
        where: { provider: "GITHUB" },
      });
      const settings = (integration?.settings ?? {}) as { accountCreatedAt?: string };

      const snapshots = await deps.prisma.metricSnapshot.findMany({
        where: {
          provider: "GITHUB",
          metricKey: {
            in: [
              "github.followers.count",
              "github.following.count",
              "github.repositories.public_count",
            ],
          },
        },
        orderBy: { periodStart: "desc" },
      });
      const latest = (key: string): number | null => {
        const row = snapshots.find((snapshot) => snapshot.metricKey === key);
        return row === undefined ? null : Number(row.value);
      };

      const { freshness } = await githubFreshness(deps, "profile");
      return c.json(
        {
          data: {
            login: integration?.externalUsername ?? null,
            accountCreatedAt: settings.accountCreatedAt ?? null,
            followers: latest("github.followers.count"),
            following: latest("github.following.count"),
            publicRepositories: latest("github.repositories.public_count"),
          },
          meta: buildMeta(c, deps, { freshness }),
        },
        200,
      );
    },
  );

  // -------------------------------------------------------------------------
  // GET /github/stats
  // -------------------------------------------------------------------------
  const StatsData = z.object({
    commits: z.object({
      total: z.number().int().nullable(),
      excludingMerges: z.number().int().nullable(),
      definition: z.string(),
    }),
    contributions: z.object({
      calendarTotal: z.number().int().nullable(),
      definition: z.string(),
      /** Why the figure is null, when it is. */
      withheldReason: z.string().nullable(),
    }),
    repositories: z.object({
      total: z.number().int(),
      public: z.number().int(),
      private: z.number().int().nullable(),
      forks: z.number().int(),
      archived: z.number().int(),
    }),
    stars: z.number().int(),
    forks: z.number().int(),
    pullRequests: z.object({ total: z.number().int(), merged: z.number().int() }),
    issues: z.object({ total: z.number().int() }),
    completeness: z.object({
      status: z.string(),
      reason: z.string().nullable(),
      coveredFrom: z.string().nullable(),
      coveredTo: z.string().nullable(),
    }),
  });

  app.openapi(
    createRoute({
      method: "get",
      path: "/github/stats",
      tags: ["GitHub"],
      summary: "Aggregate GitHub statistics",
      description:
        "Commit counts and contribution-calendar counts are reported " +
        "SEPARATELY and are not comparable - see docs/METRICS.md. Push events " +
        "are a third, uncollected metric.",
      security: [{ bearerAuth: [] }],
      middleware: [requireScope("read:github")] as const,
      responses: {
        200: {
          content: { "application/json": { schema: envelope(StatsData) } },
          description: "Statistics",
        },
        401: { content: { "application/json": { schema: ErrorSchema } }, description: "No key" },
        403: { content: { "application/json": { schema: ErrorSchema } }, description: "No scope" },
      },
    }),
    async (c) => {
      const scopes = c.get("apiKey")?.scopes ?? [];
      const includePrivate = canSeePrivate(scopes);
      const repoFilter: Prisma.GithubRepositoryWhereInput = includePrivate
        ? {}
        : { isPrivate: false };

      const [repoAgg, repoCount, publicCount, privateCount, forkCount, archivedCount] =
        await Promise.all([
          deps.prisma.githubRepository.aggregate({
            where: repoFilter,
            _sum: { stargazerCount: true, forkCount: true },
          }),
          deps.prisma.githubRepository.count({ where: repoFilter }),
          deps.prisma.githubRepository.count({ where: { isPrivate: false } }),
          includePrivate
            ? deps.prisma.githubRepository.count({ where: { isPrivate: true } })
            : Promise.resolve(null),
          deps.prisma.githubRepository.count({ where: { ...repoFilter, isFork: true } }),
          deps.prisma.githubRepository.count({ where: { ...repoFilter, isArchived: true } }),
        ]);

      const commitFilter: Prisma.GithubCommitWhereInput = includePrivate
        ? {}
        : { repository: { isPrivate: false } };

      const [commitTotal, commitNonMerge, prTotal, prMerged, issueTotal, calendarSum] =
        await Promise.all([
          deps.prisma.githubCommit.count({ where: commitFilter }),
          deps.prisma.githubCommit.count({ where: { ...commitFilter, isMergeCommit: false } }),
          deps.prisma.githubPullRequest.count({
            where: includePrivate ? {} : { isPrivateRepo: false },
          }),
          deps.prisma.githubPullRequest.count({
            where: { merged: true, ...(includePrivate ? {} : { isPrivateRepo: false }) },
          }),
          deps.prisma.githubIssue.count({
            where: includePrivate ? {} : { isPrivateRepo: false },
          }),
          deps.prisma.githubContributionDay.aggregate({ _sum: { totalContributions: true } }),
        ]);

      const { freshness, gaps } = await githubFreshness(deps, "commits");
      const coverage = freshness["github"]?.coverage ?? null;
      const integration = await deps.prisma.integration.findUnique({
        where: { provider: "GITHUB" },
      });

      const today = todayLocalDate(deps.env.APP_TIMEZONE, deps.now?.() ?? new Date());
      const completeness = resolveCompleteness({
        requested: { from: coverage?.earliestSyncedDate ?? today, to: today },
        integration:
          integration === null
            ? null
            : {
                enabled: integration.enabled,
                configured: deps.env.GITHUB_TOKEN !== undefined,
                lastSuccessfulSyncAt: integration.lastSuccessfulSyncAt,
                consecutiveFailures: integration.consecutiveFailures,
                backoffUntil: integration.backoffUntil,
                syncIntervalMinutes: integration.syncIntervalMinutes,
              },
        coverage:
          coverage === null
            ? null
            : {
                earliestSyncedDate: coverage.earliestSyncedDate as LocalDate | null,
                latestSyncedDate: coverage.latestSyncedDate as LocalDate | null,
                backfillCompleted: coverage.backfillCompleted,
                historyLimitReason: coverage.historyLimitReason,
              },
        gaps,
        observedRowCount: commitTotal,
      });

      // Never present an unsynced range as zero (requirement 4).
      const unsynced = completeness.status === "NEVER_SYNCED" || completeness.status === "NOT_CONFIGURED";

      return c.json(
        {
          data: {
            commits: {
              total: unsynced ? null : commitTotal,
              excludingMerges: unsynced ? null : commitNonMerge,
              definition:
                "Commit objects fetched from the default branch of synced " +
                "repositories, attributed to this user by GitHub. NOT the " +
                "contribution calendar.",
            },
            contributions: {
              // Withheld without the private scope: this total demonstrably
              // includes private activity (GitHub's restrictedContributionsCount)
              // and cannot be split, so serving it to a public key would leak
              // an aggregate of private work.
              calendarTotal: includePrivate
                ? (calendarSum._sum.totalContributions ?? null)
                : null,
              definition:
                "GitHub's own contribution calendar total: includes issues, " +
                "pull requests, reviews and private activity that cannot be " +
                "itemised. NOT a commit count.",
              withheldReason: includePrivate
                ? null
                : "Requires the read:github:private scope: GitHub's calendar total " +
                  "includes private-repository activity and cannot be decomposed.",
            },
            repositories: {
              total: repoCount,
              public: publicCount,
              private: privateCount,
              forks: forkCount,
              archived: archivedCount,
            },
            stars: repoAgg._sum.stargazerCount ?? 0,
            forks: repoAgg._sum.forkCount ?? 0,
            pullRequests: { total: prTotal, merged: prMerged },
            issues: { total: issueTotal },
            completeness: {
              status: completeness.status,
              reason: completeness.reason,
              coveredFrom: completeness.covered?.from ?? null,
              coveredTo: completeness.covered?.to ?? null,
            },
          },
          meta: buildMeta(c, deps, { freshness, definitions: ["github.commits.count", "github.contributions.count"] }),
        },
        200,
      );
    },
  );

  // -------------------------------------------------------------------------
  // GET /github/repositories
  // -------------------------------------------------------------------------
  const RepositorySchema = z.object({
    nameWithOwner: z.string(),
    name: z.string(),
    ownerLogin: z.string(),
    description: z.string().nullable(),
    primaryLanguage: z.string().nullable(),
    htmlUrl: z.string(),
    topics: z.array(z.string()),
    stargazerCount: z.number().int(),
    forkCount: z.number().int(),
    isPrivate: z.boolean(),
    isFork: z.boolean(),
    isArchived: z.boolean(),
    repoCreatedAt: z.string().nullable(),
    pushedAt: z.string().nullable(),
  });

  app.openapi(
    createRoute({
      method: "get",
      path: "/github/repositories",
      tags: ["GitHub"],
      summary: "Synced repositories",
      security: [{ bearerAuth: [] }],
      middleware: [requireScope("read:github")] as const,
      request: {
        query: z.object({
          limit: z.coerce.number().int().min(1).max(200).default(50).optional(),
          cursor: z.string().optional(),
          includePrivate: z.enum(["true", "false"]).optional(),
        }),
      },
      responses: {
        200: {
          content: {
            "application/json": {
              schema: envelope(
                z.object({ repositories: z.array(RepositorySchema), pagination: PaginationSchema }),
              ),
            },
          },
          description: "Repositories",
        },
        401: { content: { "application/json": { schema: ErrorSchema } }, description: "No key" },
        403: { content: { "application/json": { schema: ErrorSchema } }, description: "No scope" },
      },
    }),
    async (c) => {
      const query = c.req.valid("query");
      const limit = query.limit ?? 50;
      const scopes = c.get("apiKey")?.scopes ?? [];
      // Private rows require the private scope AND an explicit opt-in.
      const includePrivate = canSeePrivate(scopes) && query.includePrivate !== "false";

      const rows = await deps.prisma.githubRepository.findMany({
        where: {
          ...(includePrivate ? {} : { isPrivate: false }),
          nameWithOwner: { not: { contains: "#stale-" } },
          ...(query.cursor !== undefined ? { id: { gt: query.cursor } } : {}),
        },
        orderBy: { id: "asc" },
        take: limit + 1,
      });

      const page = rows.slice(0, limit);
      const { freshness } = await githubFreshness(deps, "repositories");

      return c.json(
        {
          data: {
            repositories: page.map((repo) => ({
              nameWithOwner: repo.nameWithOwner,
              name: repo.name,
              ownerLogin: repo.ownerLogin,
              description: repo.description,
              primaryLanguage: repo.primaryLanguage,
              htmlUrl: repo.htmlUrl,
              topics: repo.topics,
              stargazerCount: repo.stargazerCount,
              forkCount: repo.forkCount,
              isPrivate: repo.isPrivate,
              isFork: repo.isFork,
              isArchived: repo.isArchived,
              repoCreatedAt: repo.repoCreatedAt?.toISOString() ?? null,
              pushedAt: repo.pushedAt?.toISOString() ?? null,
            })),
            pagination: {
              limit,
              nextCursor: rows.length > limit ? (page[page.length - 1]?.id ?? null) : null,
              hasMore: rows.length > limit,
            },
          },
          meta: buildMeta(c, deps, { freshness }),
        },
        200,
      );
    },
  );

  // -------------------------------------------------------------------------
  // GET /github/commits
  // -------------------------------------------------------------------------
  const CommitSchema = z.object({
    sha: z.string(),
    repository: z.string(),
    messageHeadline: z.string(),
    committedAt: z.string(),
    authoredAt: z.string().nullable(),
    localDate: z.string(),
    isMergeCommit: z.boolean(),
    htmlUrl: z.string(),
    isPrivateRepo: z.boolean(),
  });

  app.openapi(
    createRoute({
      method: "get",
      path: "/github/commits",
      tags: ["GitHub"],
      summary: "Synced commits",
      description:
        "Dates are IST local dates derived from the commit's AUTHOR date. " +
        "Private-repository commits require the read:github:private scope.",
      security: [{ bearerAuth: [] }],
      middleware: [requireScope("read:github")] as const,
      request: { query: DateRangeQuery.extend({ repository: z.string().optional() }) },
      responses: {
        200: {
          content: {
            "application/json": {
              schema: envelope(
                z.object({ commits: z.array(CommitSchema), pagination: PaginationSchema }),
              ),
            },
          },
          description: "Commits",
        },
        401: { content: { "application/json": { schema: ErrorSchema } }, description: "No key" },
        403: { content: { "application/json": { schema: ErrorSchema } }, description: "No scope" },
      },
    }),
    async (c) => {
      const query = c.req.valid("query");
      const limit = query.limit ?? 50;
      const includePrivate = canSeePrivate(c.get("apiKey")?.scopes ?? []);

      const where: Prisma.GithubCommitWhereInput = {
        ...(includePrivate ? {} : { repository: { isPrivate: false } }),
        ...(query.repository !== undefined
          ? { repository: { nameWithOwner: query.repository } }
          : {}),
        ...(query.from !== undefined || query.to !== undefined
          ? {
              localDate: {
                ...(query.from !== undefined ? { gte: new Date(`${query.from}T00:00:00Z`) } : {}),
                ...(query.to !== undefined ? { lte: new Date(`${query.to}T00:00:00Z`) } : {}),
              },
            }
          : {}),
        ...(query.cursor !== undefined ? { id: { gt: query.cursor } } : {}),
      };

      const rows = await deps.prisma.githubCommit.findMany({
        where,
        include: { repository: { select: { nameWithOwner: true, isPrivate: true } } },
        orderBy: [{ committedAt: "desc" }, { id: "asc" }],
        take: limit + 1,
      });

      const page = rows.slice(0, limit);
      const { freshness } = await githubFreshness(deps, "commits");

      return c.json(
        {
          data: {
            commits: page.map((commit) => ({
              sha: commit.sha,
              repository: commit.repository.nameWithOwner,
              messageHeadline: commit.messageHeadline,
              committedAt: commit.committedAt.toISOString(),
              authoredAt: commit.authoredAt?.toISOString() ?? null,
              localDate: dbDateToLocalDate(commit.localDate),
              isMergeCommit: commit.isMergeCommit,
              htmlUrl: commit.htmlUrl,
              isPrivateRepo: commit.repository.isPrivate,
            })),
            pagination: {
              limit,
              nextCursor: rows.length > limit ? (page[page.length - 1]?.id ?? null) : null,
              hasMore: rows.length > limit,
            },
          },
          meta: buildMeta(c, deps, { freshness, definitions: ["github.commits.count"] }),
        },
        200,
      );
    },
  );

  // -------------------------------------------------------------------------
  // GET /github/contributions
  // -------------------------------------------------------------------------
  app.openapi(
    createRoute({
      method: "get",
      path: "/github/contributions",
      tags: ["GitHub"],
      summary: "Daily contribution calendar",
      description:
        "GitHub's own per-day contribution totals. " +
        "**Requires `read:github:private`.** GitHub's contribution calendar " +
        "includes `restrictedContributionsCount` - activity in private " +
        "repositories - and does NOT itemise it, so the per-day totals cannot " +
        "be decomposed into public and private parts. There is therefore no " +
        "public-safe version of this data, and it is gated rather than " +
        "partially served. " +
        "The per-type breakdown is null because GitHub reports it per WINDOW, " +
        "not per day - null means unavailable, never zero.",
      security: [{ bearerAuth: [] }],
      middleware: [requireScope("read:github:private")] as const,
      request: { query: DateRangeQuery },
      responses: {
        200: {
          content: {
            "application/json": {
              schema: envelope(
                z.object({
                  days: z.array(
                    z.object({
                      date: z.string(),
                      totalContributions: z.number().int(),
                      commitContributions: z.number().int().nullable(),
                      pullRequestContributions: z.number().int().nullable(),
                      issueContributions: z.number().int().nullable(),
                    }),
                  ),
                  windowTotals: z.array(
                    z.object({
                      metricKey: z.string(),
                      periodStart: z.string(),
                      periodEnd: z.string(),
                      value: z.number(),
                    }),
                  ),
                  total: z.number().int().nullable(),
                  completeness: z.object({ status: z.string(), reason: z.string().nullable() }),
                }),
              ),
            },
          },
          description: "Contribution days",
        },
        401: { content: { "application/json": { schema: ErrorSchema } }, description: "No key" },
        403: { content: { "application/json": { schema: ErrorSchema } }, description: "No scope" },
      },
    }),
    async (c) => {
      const query = c.req.valid("query");

      const rows = await deps.prisma.githubContributionDay.findMany({
        where:
          query.from !== undefined || query.to !== undefined
            ? {
                date: {
                  ...(query.from !== undefined
                    ? { gte: new Date(`${query.from}T00:00:00Z`) }
                    : {}),
                  ...(query.to !== undefined ? { lte: new Date(`${query.to}T00:00:00Z`) } : {}),
                },
              }
            : {},
        orderBy: { date: "asc" },
        take: 400,
      });

      const windowTotals = await deps.prisma.metricSnapshot.findMany({
        where: {
          provider: "GITHUB",
          granularity: "YEAR",
          metricKey: { startsWith: "github.contributions." },
        },
        orderBy: { periodStart: "asc" },
      });

      const { freshness, gaps } = await githubFreshness(deps, "contributions");
      const coverage = freshness["github"]?.coverage ?? null;
      const integration = await deps.prisma.integration.findUnique({
        where: { provider: "GITHUB" },
      });
      const today = todayLocalDate(deps.env.APP_TIMEZONE, deps.now?.() ?? new Date());

      const completeness = resolveCompleteness({
        requested: {
          from: (query.from as LocalDate | undefined) ?? coverage?.earliestSyncedDate ?? today,
          to: (query.to as LocalDate | undefined) ?? today,
        },
        integration:
          integration === null
            ? null
            : {
                enabled: integration.enabled,
                configured: deps.env.GITHUB_TOKEN !== undefined,
                lastSuccessfulSyncAt: integration.lastSuccessfulSyncAt,
                consecutiveFailures: integration.consecutiveFailures,
                backoffUntil: integration.backoffUntil,
                syncIntervalMinutes: integration.syncIntervalMinutes,
              },
        coverage:
          coverage === null
            ? null
            : {
                earliestSyncedDate: coverage.earliestSyncedDate as LocalDate | null,
                latestSyncedDate: coverage.latestSyncedDate as LocalDate | null,
                backfillCompleted: coverage.backfillCompleted,
                historyLimitReason: coverage.historyLimitReason,
              },
        gaps,
        observedRowCount: rows.length,
      });

      const total = rows.reduce((sum, row) => sum + row.totalContributions, 0);
      const trustworthy = completeness.status === "OK" || completeness.status === "NO_ACTIVITY" || completeness.status === "PARTIAL";

      return c.json(
        {
          data: {
            days: rows.map((row) => ({
              date: dbDateToLocalDate(row.date),
              totalContributions: row.totalContributions,
              commitContributions: row.commitContributions,
              pullRequestContributions: row.pullRequestContributions,
              issueContributions: row.issueContributions,
            })),
            windowTotals: windowTotals.map((snapshot) => ({
              metricKey: snapshot.metricKey,
              periodStart: dbDateToLocalDate(snapshot.periodStart),
              periodEnd: dbDateToLocalDate(snapshot.periodEnd),
              value: Number(snapshot.value),
            })),
            total: trustworthy ? total : null,
            completeness: { status: completeness.status, reason: completeness.reason },
          },
          meta: buildMeta(c, deps, {
            freshness,
            definitions: ["github.contributions.count"],
          }),
        },
        200,
      );
    },
  );

  // -------------------------------------------------------------------------
  // GET /github/pull-requests and /github/issues
  // -------------------------------------------------------------------------
  const PullRequestSchema = z.object({
    repository: z.string(),
    number: z.number().int(),
    title: z.string(),
    state: z.string(),
    merged: z.boolean(),
    additions: z.number().int(),
    deletions: z.number().int(),
    openedAt: z.string(),
    mergedAt: z.string().nullable(),
    localDate: z.string(),
    htmlUrl: z.string(),
    isPrivateRepo: z.boolean(),
  });

  app.openapi(
    createRoute({
      method: "get",
      path: "/github/pull-requests",
      tags: ["GitHub"],
      summary: "Pull requests authored by this user, in any repository",
      security: [{ bearerAuth: [] }],
      middleware: [requireScope("read:github")] as const,
      request: { query: DateRangeQuery.extend({ state: z.enum(["OPEN", "CLOSED", "MERGED"]).optional() }) },
      responses: {
        200: {
          content: {
            "application/json": {
              schema: envelope(
                z.object({
                  pullRequests: z.array(PullRequestSchema),
                  pagination: PaginationSchema,
                }),
              ),
            },
          },
          description: "Pull requests",
        },
        401: { content: { "application/json": { schema: ErrorSchema } }, description: "No key" },
        403: { content: { "application/json": { schema: ErrorSchema } }, description: "No scope" },
      },
    }),
    async (c) => {
      const query = c.req.valid("query");
      const limit = query.limit ?? 50;
      const includePrivate = canSeePrivate(c.get("apiKey")?.scopes ?? []);

      const rows = await deps.prisma.githubPullRequest.findMany({
        where: {
          ...(includePrivate ? {} : { isPrivateRepo: false }),
          ...(query.state !== undefined ? { state: query.state } : {}),
          ...(query.from !== undefined || query.to !== undefined
            ? {
                localDate: {
                  ...(query.from !== undefined
                    ? { gte: new Date(`${query.from}T00:00:00Z`) }
                    : {}),
                  ...(query.to !== undefined ? { lte: new Date(`${query.to}T00:00:00Z`) } : {}),
                },
              }
            : {}),
          ...(query.cursor !== undefined ? { id: { gt: query.cursor } } : {}),
        },
        orderBy: [{ openedAt: "desc" }, { id: "asc" }],
        take: limit + 1,
      });

      const page = rows.slice(0, limit);
      const { freshness } = await githubFreshness(deps, "pull_requests");

      return c.json(
        {
          data: {
            pullRequests: page.map((pr) => ({
              repository: pr.repoNameWithOwner,
              number: pr.number,
              title: pr.title,
              state: pr.state,
              merged: pr.merged,
              additions: pr.additions,
              deletions: pr.deletions,
              openedAt: pr.openedAt.toISOString(),
              mergedAt: pr.mergedAt?.toISOString() ?? null,
              localDate: dbDateToLocalDate(pr.localDate),
              htmlUrl: pr.htmlUrl,
              isPrivateRepo: pr.isPrivateRepo,
            })),
            pagination: {
              limit,
              nextCursor: rows.length > limit ? (page[page.length - 1]?.id ?? null) : null,
              hasMore: rows.length > limit,
            },
          },
          meta: buildMeta(c, deps, { freshness }),
        },
        200,
      );
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/github/issues",
      tags: ["GitHub"],
      summary: "Issues authored by this user, in any repository",
      security: [{ bearerAuth: [] }],
      middleware: [requireScope("read:github")] as const,
      request: { query: DateRangeQuery.extend({ state: z.enum(["OPEN", "CLOSED"]).optional() }) },
      responses: {
        200: {
          content: {
            "application/json": {
              schema: envelope(
                z.object({
                  issues: z.array(
                    z.object({
                      repository: z.string(),
                      number: z.number().int(),
                      title: z.string(),
                      state: z.string(),
                      openedAt: z.string(),
                      closedAt: z.string().nullable(),
                      localDate: z.string(),
                      htmlUrl: z.string(),
                      isPrivateRepo: z.boolean(),
                    }),
                  ),
                  pagination: PaginationSchema,
                }),
              ),
            },
          },
          description: "Issues",
        },
        401: { content: { "application/json": { schema: ErrorSchema } }, description: "No key" },
        403: { content: { "application/json": { schema: ErrorSchema } }, description: "No scope" },
      },
    }),
    async (c) => {
      const query = c.req.valid("query");
      const limit = query.limit ?? 50;
      const includePrivate = canSeePrivate(c.get("apiKey")?.scopes ?? []);

      const rows = await deps.prisma.githubIssue.findMany({
        where: {
          ...(includePrivate ? {} : { isPrivateRepo: false }),
          ...(query.state !== undefined ? { state: query.state } : {}),
          ...(query.cursor !== undefined ? { id: { gt: query.cursor } } : {}),
        },
        orderBy: [{ openedAt: "desc" }, { id: "asc" }],
        take: limit + 1,
      });

      const page = rows.slice(0, limit);
      const { freshness } = await githubFreshness(deps, "issues");

      return c.json(
        {
          data: {
            issues: page.map((issue) => ({
              repository: issue.repoNameWithOwner,
              number: issue.number,
              title: issue.title,
              state: issue.state,
              openedAt: issue.openedAt.toISOString(),
              closedAt: issue.closedAt?.toISOString() ?? null,
              localDate: dbDateToLocalDate(issue.localDate),
              htmlUrl: issue.htmlUrl,
              isPrivateRepo: issue.isPrivateRepo,
            })),
            pagination: {
              limit,
              nextCursor: rows.length > limit ? (page[page.length - 1]?.id ?? null) : null,
              hasMore: rows.length > limit,
            },
          },
          meta: buildMeta(c, deps, { freshness }),
        },
        200,
      );
    },
  );

  // -------------------------------------------------------------------------
  // GET /github/languages
  // -------------------------------------------------------------------------
  app.openapi(
    createRoute({
      method: "get",
      path: "/github/languages",
      tags: ["GitHub"],
      summary: "Language usage, weighted by bytes of code",
      description:
        "Weighted by bytes, not repository count: one abandoned one-file repo " +
        "should not weigh the same as a large active one. Forks are excluded.",
      security: [{ bearerAuth: [] }],
      middleware: [requireScope("read:github")] as const,
      responses: {
        200: {
          content: {
            "application/json": {
              schema: envelope(
                z.object({
                  languages: z.array(
                    z.object({
                      language: z.string(),
                      bytes: z.number(),
                      share: z.number(),
                      repositories: z.number().int(),
                    }),
                  ),
                  totalBytes: z.number(),
                }),
              ),
            },
          },
          description: "Languages",
        },
        401: { content: { "application/json": { schema: ErrorSchema } }, description: "No key" },
        403: { content: { "application/json": { schema: ErrorSchema } }, description: "No scope" },
      },
    }),
    async (c) => {
      const includePrivate = canSeePrivate(c.get("apiKey")?.scopes ?? []);

      const rows = await deps.prisma.githubRepositoryLanguage.findMany({
        where: {
          repository: {
            isFork: false,
            ...(includePrivate ? {} : { isPrivate: false }),
          },
        },
        select: { languageName: true, bytes: true, repositoryId: true },
      });

      const byLanguage = new Map<string, { bytes: bigint; repositories: Set<string> }>();
      for (const row of rows) {
        const entry = byLanguage.get(row.languageName) ?? {
          bytes: 0n,
          repositories: new Set<string>(),
        };
        entry.bytes += row.bytes;
        entry.repositories.add(row.repositoryId);
        byLanguage.set(row.languageName, entry);
      }

      const totalBytes = [...byLanguage.values()].reduce((sum, entry) => sum + entry.bytes, 0n);
      const languages = [...byLanguage.entries()]
        .map(([language, entry]) => ({
          language,
          bytes: Number(entry.bytes),
          share: totalBytes === 0n ? 0 : Number((entry.bytes * 10000n) / totalBytes) / 10000,
          repositories: entry.repositories.size,
        }))
        .sort((a, b) => b.bytes - a.bytes);

      const { freshness } = await githubFreshness(deps, "repositories");
      return c.json(
        {
          data: { languages, totalBytes: Number(totalBytes) },
          meta: buildMeta(c, deps, { freshness, definitions: ["github.languages.share"] }),
        },
        200,
      );
    },
  );

  return app;
}
