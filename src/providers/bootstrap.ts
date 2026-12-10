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
import type { LocalDate } from "../lib/time.ts";
import { GitHubClient } from "./github/client.ts";
import { CodeforcesClient } from "./codeforces/client.ts";
import { checkCodeforcesConfig, createCodeforcesProvider } from "./codeforces/provider.ts";
import { checkGitHubConfig, createGitHubProvider } from "./github/provider.ts";
import { LeetCodeClient } from "./leetcode/client.ts";
import { checkLeetCodeConfig, createLeetCodeProvider } from "./leetcode/provider.ts";
import { recordLimitation, recordObservationWindowGap } from "../sync/coverage.ts";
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

/** Test helper: clears the module-level registry between suites. */
export function resetProviders(): void {
  clearRegistryForTesting();
}
