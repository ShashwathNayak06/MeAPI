/**
 * Idempotent seed: the owner profile and one integration row per provider.
 *
 * Safe to re-run. Everything is an upsert keyed on a natural identity, and
 * runtime state (cursors, failure counts, last sync times) is never reset by a
 * re-seed - only configuration is written. Re-seeding must not silently undo
 * sync progress.
 */
import { parseEnv } from "../src/config/env.ts";
import { createPrismaClient } from "../src/db/client.ts";
import type { Provider } from "../src/generated/prisma/enums.ts";

const env = parseEnv(process.env);
const prisma = createPrismaClient({ databaseUrl: env.DATABASE_URL });

interface ProviderSeed {
  readonly provider: Provider;
  readonly externalUsername: string | undefined;
  readonly displayLabel: string;
  readonly syncIntervalMinutes: number;
  readonly configured: boolean;
  /**
   * Narrowed to JSON scalars rather than `unknown`: Prisma's InputJsonValue
   * will not accept Record<string, unknown>, and keeping the type honest here
   * is better than casting at each call site.
   */
  readonly settings: Record<string, string | number | boolean>;
}

const providerSeeds: readonly ProviderSeed[] = [
  {
    provider: "GITHUB",
    externalUsername: env.GITHUB_USERNAME,
    displayLabel: "GitHub",
    syncIntervalMinutes: 360,
    configured: env.GITHUB_USERNAME !== undefined && env.GITHUB_TOKEN !== undefined,
    settings: {
      // Agreed in Phase 1 (R2): private repository activity is synced but
      // never exposed on public endpoints.
      includePrivateRepositories: true,
      excludeForks: true,
      excludeMergeCommits: true,
    },
  },
  {
    provider: "LEETCODE",
    externalUsername: env.LEETCODE_USERNAME,
    displayLabel: "LeetCode",
    syncIntervalMinutes: 720,
    configured: env.LEETCODE_USERNAME !== undefined,
    settings: {
      // Verified in Phase 1 (F9): there is no submission history endpoint, so
      // history accrues forward and cannot be backfilled.
      submissionHistoryBackfillPossible: false,
    },
  },
  {
    provider: "CODEFORCES",
    externalUsername: env.CODEFORCES_HANDLE,
    displayLabel: "Codeforces",
    syncIntervalMinutes: 720,
    configured: env.CODEFORCES_HANDLE !== undefined,
    settings: {
      // Verified in Phase 1 (F5): tags are reliable on problemset.problems,
      // not on user.status submissions.
      seedProblemsetForTags: true,
    },
  },
  {
    provider: "WAKATIME",
    externalUsername: undefined,
    displayLabel: "WakaTime",
    syncIntervalMinutes: 360,
    configured: env.WAKATIME_API_KEY !== undefined,
    settings: {
      // Agreed in Phase 1 (R3): free plan, so deep backfill is not expected.
      plan: "free",
      deepBackfillExpected: false,
    },
  },
];

async function main(): Promise<void> {
  const profile = await prisma.profile.upsert({
    where: { id: 1 },
    update: { timezone: env.APP_TIMEZONE },
    create: {
      id: 1,
      displayName: env.GITHUB_USERNAME ?? "Owner",
      timezone: env.APP_TIMEZONE,
    },
  });
  console.log(`profile: ${profile.displayName} (timezone ${profile.timezone})`);

  for (const seed of providerSeeds) {
    // A provider whose credentials have just appeared needs enabling, or the
    // scheduler never picks it up and the row sits at enabled=false for ever.
    // But "enabled" is also an owner preference, and a re-seed must not undo a
    // deliberate shut-off. `lastSuccessfulSyncAt` separates the two cases: a
    // provider that has never synced successfully was never working, so a
    // disabled row is "not configured yet" rather than "turned off". Once it
    // has synced, the stored preference wins.
    //
    // (Residual case: configuring a provider and disabling it BEFORE its first
    // successful sync is undone by a re-seed. Recoverable in one request, and
    // the alternative - a provider silently never syncing - is worse.)
    const existing = await prisma.integration.findUnique({
      where: { provider: seed.provider },
      select: { enabled: true, lastSuccessfulSyncAt: true },
    });
    const adoptAsNewlyConfigured =
      seed.configured &&
      existing !== null &&
      !existing.enabled &&
      existing.lastSuccessfulSyncAt === null;

    const integration = await prisma.integration.upsert({
      where: { provider: seed.provider },
      // Only configuration is updated. cursor and failure counts are
      // intentionally absent so a re-seed cannot clobber sync progress.
      //
      // A re-seed will DISABLE an integration whose credentials have gone away.
      // An enabled integration with no credentials is not a preference to
      // respect - it just schedules syncs that are guaranteed to fail.
      update: {
        // When credentials are gone, the stored handle is cleared too. Leaving
        // a stale handle behind (a template placeholder, say) makes
        // /integrations report a username for a provider that cannot sync.
        externalUsername: seed.externalUsername ?? null,
        ...(seed.configured ? {} : { enabled: false }),
        ...(adoptAsNewlyConfigured ? { enabled: true } : {}),
        displayLabel: seed.displayLabel,
        settings: seed.settings,
      },
      create: {
        provider: seed.provider,
        // Enabled only when credentials are actually present; an enabled
        // integration with no credentials would just fail on a schedule.
        enabled: seed.configured,
        ...(seed.externalUsername !== undefined
          ? { externalUsername: seed.externalUsername }
          : {}),
        displayLabel: seed.displayLabel,
        syncIntervalMinutes: seed.syncIntervalMinutes,
        settings: seed.settings,
      },
    });
    console.log(
      `integration: ${integration.provider} enabled=${integration.enabled} ` +
        `configured=${seed.configured}` +
        (seed.configured ? "" : " (missing credentials - will not be scheduled)"),
    );
  }
}

try {
  await main();
} finally {
  await prisma.$disconnect();
}
