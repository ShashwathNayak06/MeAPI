/**
 * Provider registration.
 *
 * The one place that changes when a provider is added. Each provider is
 * registered only when it is actually configured, so `/integrations` reports
 * "not configured" rather than advertising a capability that cannot answer.
 */
import type { Env } from "../config/env.ts";
import type { PrismaClient } from "../db/client.ts";
import type { Logger } from "../lib/logger.ts";
import { addLocalDays, type LocalDate } from "../lib/time.ts";
import { GitHubClient } from "./github/client.ts";
import { CodeforcesClient } from "./codeforces/client.ts";
import { checkCodeforcesConfig, createCodeforcesProvider } from "./codeforces/provider.ts";
import { checkGitHubConfig, createGitHubProvider } from "./github/provider.ts";
import { LeetCodeClient } from "./leetcode/client.ts";
import { checkLeetCodeConfig, createLeetCodeProvider } from "./leetcode/provider.ts";
import { WakaTimeClient } from "./wakatime/client.ts";
import { checkWakaTimeConfig, createWakaTimeProvider } from "./wakatime/provider.ts";
import {
  clearLimitation,
  recordCoverageGap,
  recordLimitation,
  recordObservationWindowGap,
} from "../sync/coverage.ts";
import { clearRegistryForTesting, registerProvider } from "./registry.ts";

export interface BootstrapOptions {
  readonly env: Env;
  readonly prisma: PrismaClient;
  readonly logger: Logger;
  /** Injected in tests to keep everything offline. */
  readonly fetchImpl?: typeof fetch;
  readonly maxRepositoriesForCommits?: number;
}

export function registerProviders(options: BootstrapOptions): void {
  registerGitHub(options);
  registerCodeforces(options);
  registerLeetCode(options);
  registerWakaTime(options);
}

/**
 * Each provider registers independently.
 *
 * Previously an unconfigured GitHub returned early and silently prevented every
 * other provider from registering - exactly the cross-provider coupling the
 * architecture is meant to forbid.
 */
function registerGitHub(options: BootstrapOptions): void {
  const { env, prisma, logger } = options;

  const githubConfig = checkGitHubConfig(env as unknown as Record<string, string | undefined>);
  if (!githubConfig.configured) {
    logger.info("github provider not registered", { missing: githubConfig.missing });
    return;
  }

  const client = new GitHubClient({
    token: env.GITHUB_TOKEN as string,
    ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
    onRateLimit: (info) => {
      logger.warn("github rate limit low; throttling", {
        remaining: info.remaining,
        resetAt: info.resetAt.toISOString(),
      });
    },
  });

  registerProvider(
    createGitHubProvider({
      login: env.GITHUB_USERNAME as string,
      client,
      timeZone: env.APP_TIMEZONE,
      backfillStartDate: env.SYNC_BACKFILL_START_DATE as LocalDate | undefined,
      ...(options.maxRepositoriesForCommits !== undefined
        ? { maxRepositoriesForCommits: options.maxRepositoriesForCommits }
        : {}),

      readRepositories: async () => {
        const rows = await prisma.githubRepository.findMany({
          // Archived repositories still hold history worth keeping, but they
          // cannot gain commits, so skip them on incremental runs.
          where: { nameWithOwner: { not: { contains: "#stale-" } } },
          select: {
            externalId: true,
            nameWithOwner: true,
            isPrivate: true,
            commitCursor: true,
          },
          orderBy: { pushedAt: "desc" },
        });
        return rows;
      },

      onLimitation: async (capability, limitation) => {
        // Best effort: a missing caveat must not fail a sync that worked.
        await recordLimitation(prisma, "GITHUB", capability, limitation).catch(
          (error: unknown) => {
            logger.debug("could not record coverage limitation", { capability, error });
          },
        );
      },

      readContributedRepoNames: async () => {
        // Written by the `contributions` capability: repositories GitHub says
        // I committed to, including ones I do not own.
        const snapshots = await prisma.metricSnapshot.findMany({
          where: { provider: "GITHUB", metricKey: "github.contributions.repositories" },
          select: { metadata: true },
        });
        const names = new Set<string>();
        for (const snapshot of snapshots) {
          const metadata = snapshot.metadata as { repositories?: unknown };
          if (Array.isArray(metadata.repositories)) {
            for (const name of metadata.repositories) {
              if (typeof name === "string") names.add(name);
            }
          }
        }
        return [...names];
      },
    }),
  );

  logger.info("github provider registered", { login: env.GITHUB_USERNAME });
}

function registerCodeforces(options: BootstrapOptions): void {
  const { env, prisma, logger } = options;

  const config = checkCodeforcesConfig(env as unknown as Record<string, string | undefined>);
  if (!config.configured) {
    logger.info("codeforces provider not registered", { missing: config.missing });
    return;
  }

  // No credential: the Codeforces API is public, so the handle is the whole
  // configuration and there is nothing to redact.
  const client = new CodeforcesClient({
    ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
  });

  registerProvider(
    createCodeforcesProvider({
      handle: env.CODEFORCES_HANDLE as string,
      client,
      timeZone: env.APP_TIMEZONE,
      countProblemsAddedSince: (since) =>
        prisma.problem.count({
          where: { provider: "CODEFORCES", firstSeenAt: { gt: since } },
        }),
      onLimitation: async (capability, limitation) => {
        await recordLimitation(prisma, "CODEFORCES", capability, limitation).catch(
          (error: unknown) => {
            logger.debug("could not record coverage limitation", { capability, error });
          },
        );
      },
    }),
  );

  logger.info("codeforces provider registered", { handle: env.CODEFORCES_HANDLE });
}

function registerLeetCode(options: BootstrapOptions): void {
  const { env, prisma, logger } = options;

  const config = checkLeetCodeConfig(env as unknown as Record<string, string | undefined>);
  if (!config.configured) {
    logger.info("leetcode provider not registered", { missing: config.missing });
    return;
  }

  // No session cookie is passed, deliberately: public profile data only.
  const client = new LeetCodeClient({
    ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
  });

  registerProvider(
    createLeetCodeProvider({
      username: env.LEETCODE_USERNAME as string,
      client,
      timeZone: env.APP_TIMEZONE,

      // Gap detection: how many of these submission ids do we already hold?
      countKnownSubmissions: (externalIds) =>
        prisma.problemSubmission.count({
          where: { provider: "LEETCODE", externalId: { in: [...externalIds] } },
        }),

      // Enrichment is one request per problem, so it is driven by what we
      // hold and still do not know - bounded and self-terminating.
      listProblemsNeedingMetadata: async () => {
        const rows = await prisma.problem.findMany({
          where: { provider: "LEETCODE", difficulty: "UNKNOWN" },
          select: { externalId: true },
          orderBy: { firstSeenAt: "desc" },
          take: 25,
        });
        return rows.map((row) => row.externalId);
      },

      onWindowSaturated: async (window) => {
        // The helper decides what was actually missed: whole days between the
        // last observed date and this window, a within-day limitation when the
        // two are contiguous, or nothing at all on a first sync.
        await recordObservationWindowGap(prisma, "LEETCODE", "recent_submissions", {
          ...window,
          // The provider does not expose submissions older than its window;
          // this is an absent capability, not a failure on our side.
          reason: "NOT_SUPPORTED_BY_PROVIDER",
        }).catch((error: unknown) => {
          logger.debug("could not record leetcode window gap", { error });
        });
      },

      onLimitation: async (capability, limitation) => {
        await recordLimitation(prisma, "LEETCODE", capability, limitation).catch(
          (error: unknown) => {
            logger.debug("could not record coverage limitation", { capability, error });
          },
        );
      },
    }),
  );

  logger.info("leetcode provider registered", { username: env.LEETCODE_USERNAME });
}

function registerWakaTime(options: BootstrapOptions): void {
  const { env, prisma, logger } = options;

  const config = checkWakaTimeConfig(env as unknown as Record<string, string | undefined>);
  if (!config.configured) {
    // The reason matters here more than for the other providers: the common
    // failure is a plugin API key where a personal OAuth token is needed, and
    // that reads as "broken credential" unless it is named.
    logger.info("wakatime provider not registered", {
      missing: config.missing,
      reason: config.reason,
    });
    return;
  }

  const client = new WakaTimeClient({
    token: env.WAKATIME_OAUTH_TOKEN as string,
    ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
  });

  registerProvider(
    createWakaTimeProvider({
      client,
      timeZone: env.APP_TIMEZONE,
      overlapDays: env.WAKATIME_OVERLAP_DAYS,
      chunkDays: env.WAKATIME_SUMMARY_CHUNK_DAYS,

      // Learned from `all_time`, so the backfill never walks back past the
      // account's own first day and call it a retention wall.
      readAccountEarliest: async () => {
        const row = await prisma.integration.findUnique({
          where: { provider: "WAKATIME" },
          select: { settings: true },
        });
        const settings = (row?.settings ?? {}) as Record<string, unknown>;
        const value = settings["accountEarliestDate"];
        return typeof value === "string" ? (value as LocalDate) : null;
      },

      onRetentionBoundary: async ({ earliestServed, accountEarliest, measuredWindowDays }) => {
        // Only a real gap if the account HAS data we cannot reach. Without an
        // account start date there is nothing to claim is missing, and
        // inventing an unbounded gap would be worse than saying nothing.
        if (accountEarliest === null) return;
        if (accountEarliest >= earliestServed) return;
        await recordCoverageGap(prisma, "WAKATIME", "daily_summaries", {
          startDate: accountEarliest,
          endDate: addLocalDays(earliestServed, -1),
          reason: "PLAN_RESTRICTED",
          detail:
            `The account has activity from ${accountEarliest}, but this plan ` +
            `served daily summaries only back to ${earliestServed} ` +
            `(${measuredWindowDays} day window, measured on this account). ` +
            `Days stored before the window closed remain stored permanently; ` +
            `this range was never readable by this integration.`,
        }).catch((error: unknown) => {
          logger.debug("could not record wakatime retention gap", { error });
        });
      },

      onLimitation: async (capability, limitation) => {
        await recordLimitation(prisma, "WAKATIME", capability, limitation).catch(
          (error: unknown) => {
            logger.debug("could not record coverage limitation", { capability, error });
          },
        );
      },

      onLimitationCleared: async (capability, code) => {
        await clearLimitation(prisma, "WAKATIME", capability, code).catch(
          (error: unknown) => {
            logger.debug("could not clear coverage limitation", { capability, code, error });
          },
        );
      },
    }),
  );

  logger.info("wakatime provider registered", {
    overlapDays: env.WAKATIME_OVERLAP_DAYS,
    chunkDays: env.WAKATIME_SUMMARY_CHUNK_DAYS,
  });
}

/** Test helper: clears the module-level registry between suites. */
export function resetProviders(): void {
  clearRegistryForTesting();
}
