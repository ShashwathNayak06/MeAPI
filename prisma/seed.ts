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
    syncIntervalMinutes: env.GITHUB_SYNC_INTERVAL_MINUTES,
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
    syncIntervalMinutes: env.LEETCODE_SYNC_INTERVAL_MINUTES,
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
    syncIntervalMinutes: env.CODEFORCES_SYNC_INTERVAL_MINUTES,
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
    syncIntervalMinutes: env.WAKATIME_SYNC_INTERVAL_MINUTES,
    // The OAuth token, NOT the plugin API key: the REST API refuses API keys
    // outright (F30), so their presence is not configuration. Marking this
    // provider configured from the API key is what made the seed report
    // enabled=true for a provider whose adapter would not even register.
    configured: env.WAKATIME_OAUTH_TOKEN !== undefined,
    settings: {
      // Phase 1 (R3) assumed the free plan means a shallow backfill. The
      // adapter no longer assumes a window at all - it measures one and
      // records what it found (requirement 1).
      plan: "free",
      retentionWindowMeasuredNotAssumed: true,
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
    // deliberate shut-off.
    //
    // `disabled_by_owner_at` is what separates the two, and it is the whole
    // point of the column. Phase 4.2 used `lastSuccessfulSyncAt === null` as a
    // proxy for "never really configured", which is unreliable in both
    // directions: it also matches a correctly configured provider whose first
    // sync has not run yet or has only ever failed (so a deliberate disable
    // would be silently undone), and it stops matching the moment a provider
    // the owner later disables has one successful sync behind it. An explicit
    // timestamp records the DECISION instead of guessing at it from history.
    const existing = await prisma.integration.findUnique({
      where: { provider: seed.provider },
      select: {
        enabled: true,
        configuredAt: true,
        disabledByOwnerAt: true,
        settings: true,
      },
    });
    const adoptAsNewlyConfigured =
      seed.configured &&
      existing !== null &&
      !existing.enabled &&
      existing.disabledByOwnerAt === null;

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
        // Stamped once, the first time credentials are seen. Never cleared
        // when they go away: that is exactly how CONFIGURATION_REMOVED stays
        // distinguishable from NEVER_CONFIGURED, so a provider whose key was
        // rotated out keeps serving what it already synced instead of
        // reporting NOT_CONFIGURED and discarding real data (D23).
        ...(seed.configured && existing?.configuredAt == null
          ? { configuredAt: new Date() }
          : {}),
        displayLabel: seed.displayLabel,
        // Configuration, not runtime state: a changed env var must take
        // effect on re-seed, or the documented default and the stored value
        // drift apart and the scheduler quietly uses the old one.
        syncIntervalMinutes: seed.syncIntervalMinutes,
        // MERGED, never replaced.
        //
        // `settings` holds two different things: static configuration from
        // this file, and facts the adapters themselves write during a sync.
        // Replacing the whole object destroyed the second kind - and one of
        // those keys is load-bearing. WakaTime stores `accountEarliestDate`
        // there, which is the floor that stops the backfill walking into dates
        // before the account existed; WakaTime answers HTTP 200 with
        // zero-filled days for any range, so losing that floor would store 90
        // days of fabricated "measured zero coding activity" (F35).
        //
        // Seed keys win on conflict, because they are the configuration; every
        // other key is left exactly as the adapter wrote it.
        settings: {
          ...((existing?.settings ?? {}) as Record<string, string | number | boolean>),
          ...seed.settings,
        },
      },
      create: {
        provider: seed.provider,
        // Enabled only when credentials are actually present; an enabled
        // integration with no credentials would just fail on a schedule.
        enabled: seed.configured,
        ...(seed.configured ? { configuredAt: new Date() } : {}),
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
