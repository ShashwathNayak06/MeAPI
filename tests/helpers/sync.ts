/**
 * Sync-engine test harness: real PostgreSQL, real engine, mocked GitHub.
 *
 * The transport is the only thing faked. Everything else - transactions,
 * constraints, cursors, coverage - is the real implementation, because the
 * properties being tested (idempotency, cursor safety, locking) only exist in
 * the database.
 */
import { createPrismaClient, type PrismaClient } from "../../src/db/client.ts";
import { createSilentLogger, type Logger } from "../../src/lib/logger.ts";
import type { LocalDate } from "../../src/lib/time.ts";
import { GitHubClient } from "../../src/providers/github/client.ts";
import { createGitHubProvider } from "../../src/providers/github/provider.ts";
import { clearRegistryForTesting, registerProvider } from "../../src/providers/registry.ts";
import { recordLimitation } from "../../src/sync/coverage.ts";
import { SyncEngine } from "../../src/sync/engine.ts";
import { loadTestEnv } from "./app.ts";
import { assertTestDatabase } from "./database-guard.ts";
import { createGitHubMock, type MockScenario, type MockTransport } from "./github-mock.ts";

export interface SyncHarness {
  readonly prisma: PrismaClient;
  readonly engine: SyncEngine;
  readonly mock: MockTransport;
  readonly logger: Logger;
  /**
   * Re-registers THIS harness's provider in the global registry.
   *
   * The registry is module state, so building a second harness inside a test
   * replaces the first one's provider. Any test using a shared harness must
   * call this first, or it silently runs against another test's mock - which
   * is exactly the bug these tests caught.
   */
  register(): void;
}

export const TEST_LOGIN = "octo-dev";

export interface HarnessOptions {
  readonly scenario?: MockScenario;
  readonly backfillStartDate?: LocalDate;
  readonly maxAttempts?: number;
  readonly maxRepositoriesForCommits?: number;
  readonly now?: () => Date;
}

export function createSyncHarness(options: HarnessOptions = {}): SyncHarness {
  const env = loadTestEnv();
  const prisma = createPrismaClient({ databaseUrl: env.DATABASE_URL });
  const logger = createSilentLogger();
  const mock = createGitHubMock(options.scenario ?? {});

  const client = new GitHubClient({
    token: "ghp_testtoken1234567890abcdefghij",
    fetchImpl: mock.fetchImpl,
    sleep: async () => undefined,
  });

  const buildProvider = () =>
    createGitHubProvider({
      login: TEST_LOGIN,
      client,
      timeZone: "Asia/Kolkata",
      backfillStartDate: options.backfillStartDate ?? ("2026-12-01" as LocalDate),
      ...(options.maxRepositoriesForCommits !== undefined
        ? { maxRepositoriesForCommits: options.maxRepositoriesForCommits }
        : {}),
      readRepositories: () =>
        prisma.githubRepository.findMany({
          where: { nameWithOwner: { not: { contains: "#stale-" } } },
          select: { externalId: true, nameWithOwner: true, isPrivate: true, commitCursor: true },
          orderBy: { pushedAt: "desc" },
        }),
      onLimitation: async (capability, limitation) => {
        await recordLimitation(prisma, "GITHUB", capability, limitation).catch(() => undefined);
      },

      readContributedRepoNames: async () => {
        const rows = await prisma.metricSnapshot.findMany({
          where: { provider: "GITHUB", metricKey: "github.contributions.repositories" },
          select: { metadata: true },
        });
        const names = new Set<string>();
        for (const row of rows) {
          const metadata = row.metadata as { repositories?: unknown };
          if (Array.isArray(metadata.repositories)) {
            for (const name of metadata.repositories) {
              if (typeof name === "string") names.add(name);
            }
          }
        }
        return [...names];
      },
    });

  const register = (): void => {
    clearRegistryForTesting();
    registerProvider(buildProvider());
  };
  register();

  const engine = new SyncEngine({
    prisma,
    logger,
    timeZone: "Asia/Kolkata",
    backoff: { baseSeconds: 1, maxSeconds: 2, random: () => 0 },
    maxAttempts: options.maxAttempts ?? 2,
    backfillStartDate: options.backfillStartDate ?? ("2026-12-01" as LocalDate),
    env: {
      GITHUB_USERNAME: TEST_LOGIN,
      GITHUB_TOKEN: "ghp_testtoken1234567890abcdefghij",
    },
    ...(options.now !== undefined ? { now: options.now } : {}),
    // Never actually sleep between retries.
    sleep: async () => undefined,
  });

  return { prisma, engine, mock, logger, register };
}

/**
 * Clears every table a GitHub sync writes, so each test starts from a known
 * state. TRUNCATE ... CASCADE is used rather than deleteMany for speed and to
 * reset the dependent rows in one statement.
 */
export async function resetSyncState(prisma: PrismaClient): Promise<void> {
  // The last line of defence: verify the LIVE connection is the test database
  // before truncating anything. A config-only check would not survive a test
  // that builds its own client.
  await assertTestDatabase(prisma);

  await prisma.$executeRawUnsafe(`
    TRUNCATE TABLE
      github_commits,
      github_repository_languages,
      github_pull_requests,
      github_issues,
      github_repositories,
      github_contribution_days,
      activity_events,
      daily_metrics,
      metric_snapshots,
      provider_coverage,
      coverage_gaps,
      sync_logs,
      sync_jobs
    RESTART IDENTITY CASCADE
  `);

  await prisma.integration.upsert({
    where: { provider: "GITHUB" },
    update: {
      enabled: true,
      externalUsername: TEST_LOGIN,
      lastSuccessfulSyncAt: null,
      consecutiveFailures: 0,
      backoffUntil: null,
      lastErrorMessage: null,
      cursor: null,
    },
    create: {
      provider: "GITHUB",
      enabled: true,
      externalUsername: TEST_LOGIN,
      syncIntervalMinutes: 360,
    },
  });
}
