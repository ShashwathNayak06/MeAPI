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
import { recordLimitation } from "../sync/coverage.ts";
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

/** Test helper: clears the module-level registry between suites. */
export function resetProviders(): void {
  clearRegistryForTesting();
}
