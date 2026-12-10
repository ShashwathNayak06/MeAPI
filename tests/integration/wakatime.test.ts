/**
 * WakaTime provider: normalisation, sync, revision handling and API.
 *
 * The distinctive risks of this provider, each with a test below:
 *
 *   - summing the five breakdown dimensions, which multiplies real time by 5
 *   - treating a 0-second day as "no data", or an absent day as 0
 *   - re-labelling an already-aggregated day into another timezone
 *   - never re-reading a day, so today's total freezes at its morning value
 *   - assuming a 14-day free window instead of measuring it
 *   - serving project names, which identify clients and employers
 *   - reporting a plugin API key as a generic credential failure
 */
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { createApp } from "../../src/app.ts";
import { createPrismaClient } from "../../src/db/client.ts";
import { createSilentLogger } from "../../src/lib/logger.ts";
import { resolveEnablement } from "../../src/lib/integration-state.ts";
import { WakaTimeClient } from "../../src/providers/wakatime/client.ts";
import {
  humanizeSeconds,
  normalizeDay,
  normalizeProfile,
  RESTRICTED_DIMENSIONS,
} from "../../src/providers/wakatime/normalize.ts";
import {
  checkWakaTimeConfig,
  createWakaTimeProvider,
} from "../../src/providers/wakatime/provider.ts";
import { WakaSummariesSchema, WakaUserSchema } from "../../src/providers/wakatime/schemas.ts";
import { clearRegistryForTesting, registerProvider } from "../../src/providers/registry.ts";
import { recordCoverageGap, recordLimitation } from "../../src/sync/coverage.ts";
import { SyncEngine } from "../../src/sync/engine.ts";
import { addLocalDays, type LocalDate } from "../../src/lib/time.ts";
import { authHeaders, createTestKey, deleteTestKeys, loadTestEnv } from "../helpers/app.ts";
import { assertTestDatabase } from "../helpers/database-guard.ts";
import { createWakaTimeMock, type WakaMockScenario } from "../helpers/wakatime-mock.ts";

const TOKEN = "waka_tok_mock_token_value";
const env = loadTestEnv({ WAKATIME_OAUTH_TOKEN: TOKEN, APP_TIMEZONE: "Asia/Kolkata" });
const logger = createSilentLogger();
const prisma = createPrismaClient({ databaseUrl: env.DATABASE_URL });

/** Fixed "now" so date arithmetic in tests is deterministic. */
const NOW = new Date("2026-12-10T09:00:00Z");

function harness(scenario: WakaMockScenario = {}, overrides: { overlapDays?: number } = {}) {
  const mock = createWakaTimeMock(scenario);
  const client = new WakaTimeClient({
    token: TOKEN,
    fetchImpl: mock.fetchImpl,
    sleep: async () => undefined,
    minIntervalMs: 0,
  });

  const register = (): void => {
    clearRegistryForTesting();
    registerProvider(
      createWakaTimeProvider({
        client,
        timeZone: "Asia/Kolkata",
        overlapDays: overrides.overlapDays ?? 3,
        chunkDays: 5,
        now: () => NOW,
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
          if (accountEarliest === null || accountEarliest >= earliestServed) return;
          await recordCoverageGap(prisma, "WAKATIME", "daily_summaries", {
            startDate: accountEarliest,
            endDate: addLocalDays(earliestServed, -1),
            reason: "PLAN_RESTRICTED",
            detail:
              `Account has activity from ${accountEarliest}; the plan served only ` +
              `back to ${earliestServed} (${measuredWindowDays} day window).`,
          }).catch(() => undefined);
        },
        onLimitation: async (capability, limitation) => {
          await recordLimitation(prisma, "WAKATIME", capability, limitation).catch(
            () => undefined,
          );
        },
      }),
    );
  };
  register();

  const engine = new SyncEngine({
    prisma,
    logger,
    timeZone: "Asia/Kolkata",
    backoff: { baseSeconds: 1, maxSeconds: 2, random: () => 0 },
    maxAttempts: 1,
    env: { WAKATIME_OAUTH_TOKEN: TOKEN },
    sleep: async () => undefined,
    now: () => NOW,
  });

  return { mock, engine, register };
}

async function reset(): Promise<void> {
  await assertTestDatabase(prisma);
  await prisma.$executeRawUnsafe(`
    TRUNCATE TABLE coding_breakdowns, coding_day_summaries, daily_metrics,
      activity_events, metric_snapshots, provider_coverage, coverage_gaps,
      sync_logs, sync_jobs
    RESTART IDENTITY CASCADE
  `);
  await prisma.integration.upsert({
    where: { provider: "WAKATIME" },
    update: {
      enabled: true,
      externalUsername: null,
      lastSuccessfulSyncAt: null,
      consecutiveFailures: 0,
      backoffUntil: null,
      disabledByOwnerAt: null,
      configuredAt: new Date(),
      settings: {},
    },
    create: {
      provider: "WAKATIME",
      enabled: true,
      configuredAt: new Date(),
      syncIntervalMinutes: 360,
    },
  });
}

let shared = harness();

beforeEach(async () => {
  // Rebuilt per test, not just re-registered: the mock is STATEFUL
  // (`setSeconds` simulates a day being revised), so reusing one instance
  // leaks a revision from the test that made it into every later test.
  shared = harness();
  await reset();
});

afterAll(async () => {
  await deleteTestKeys(prisma);
  await prisma.$disconnect();
});

const fullSync = (h = shared) =>
  h.engine.run({ provider: "WAKATIME", mode: "FULL_BACKFILL", trigger: "MANUAL" });
const incrementalSync = (h = shared) =>
  h.engine.run({ provider: "WAKATIME", mode: "INCREMENTAL", trigger: "MANUAL" });

// ---------------------------------------------------------------------------
// Configuration diagnosis
// ---------------------------------------------------------------------------

describe("credential type", () => {
  test("an API key alone is reported as the wrong KIND of credential", () => {
    const status = checkWakaTimeConfig({ WAKATIME_API_KEY: "waka_11111111-2222-3333-4444-555555555555" });
    expect(status.configured).toBe(false);
    expect(status.missing).toEqual(["WAKATIME_OAUTH_TOKEN"]);
    // The distinction that saves an hour of debugging: this is not an expired
    // secret, it is the wrong sort of secret.
    expect(status.reason).toMatch(/only inside editor plugins|only for plugins/i);
    expect(status.reason).toMatch(/wakatime\.com\/oauth/);
  });

  test("a plugin key pasted into the token variable is caught before any request", () => {
    const status = checkWakaTimeConfig({
      WAKATIME_OAUTH_TOKEN: "waka_11111111-2222-3333-4444-555555555555",
    });
    expect(status.configured).toBe(false);
    expect(status.reason).toMatch(/plugin API key/i);
  });

  test("a personal OAuth token is accepted", () => {
    expect(checkWakaTimeConfig({ WAKATIME_OAUTH_TOKEN: TOKEN }).configured).toBe(true);
  });

  test("the live 403 refusal is classified UNAUTHORIZED and not retried", async () => {
    const refused = harness({ refusePluginKey: true });
    const result = await fullSync(refused);
    expect(result.status).toBe("FAILED");
    const profile = result.capabilities.find((outcome) => outcome.capability === "profile");
    expect(profile?.errorKind).toBe("UNAUTHORIZED");
    expect(profile?.errorMessage).toMatch(/personal oauth token/i);
    // One attempt at the profile endpoint: no encoding or retry can change the
    // answer. (countCalls matches by substring and every endpoint lives under
    // /users/current, so this counts the exact path.)
    expect(
      refused.mock.requests.filter((request) => request.path.endsWith("/users/current")).length,
    ).toBe(1);
  });

  test("a plugin key is never sent to a read endpoint at all", async () => {
    // Verified live: `Bearer <plugin key>` answers a bare 401 "Unauthorized",
    // so without this pre-flight refusal the operator would be told the
    // credential is expired or revoked when it is simply the wrong kind. And a
    // write credential has no business being sent to a read endpoint.
    const calls: string[] = [];
    const client = new WakaTimeClient({
      token: "waka_11111111-2222-3333-4444-555555555555",
      fetchImpl: (async (input: unknown) => {
        calls.push(String(input));
        return new Response("{}", { status: 200 });
      }) as unknown as typeof fetch,
    });

    await expect(client.get("/users/current")).rejects.toThrow(/plugin API key/i);
    expect(calls).toHaveLength(0);
    expect(client.stats.requests).toBe(0);
  });

  test("an expired token is reported as expired, not as the wrong kind", async () => {
    const expired = harness({ expiredToken: true });
    const result = await fullSync(expired);
    expect(result.status).toBe("FAILED");
    const profile = result.capabilities.find((outcome) => outcome.capability === "profile");
    expect(profile?.errorMessage).toMatch(/missing, expired or revoked/i);
  });

  test("the token never appears in a URL", async () => {
    await fullSync();
    for (const request of shared.mock.requests) {
      expect(request.path).not.toContain(TOKEN);
      expect(JSON.stringify(request.query)).not.toContain(TOKEN);
      // It belongs in the header, and as Bearer rather than Basic.
      expect(request.authorization).toBe(`Bearer ${TOKEN}`);
    }
  });
});

// ---------------------------------------------------------------------------
// Pure normalisation
// ---------------------------------------------------------------------------

describe("normalisation", () => {
  const dayPayload = {
    grand_total: { total_seconds: 3600, text: "1 hr" },
    range: { date: "2026-12-09", timezone: "Asia/Kolkata", start: "2026-12-08T18:30:00Z" },
    languages: [
      { name: "TypeScript", total_seconds: 2400, percent: 66.7 },
      { name: "SQL", total_seconds: 1200, percent: 33.3 },
    ],
    projects: [{ name: "meapi", total_seconds: 3600, percent: 100 }],
    editors: [{ name: "VS Code", total_seconds: 3600, percent: 100 }],
    operating_systems: [{ name: "Windows", total_seconds: 3600, percent: 100 }],
    categories: [{ name: "Coding", total_seconds: 3600, percent: 100 }],
  };

  test("the day total comes from grand_total, never from summing breakdowns", () => {
    const record = normalizeDay(dayPayload);
    // Each dimension sums to 3600, and there are five of them. Summing
    // breakdowns would report 18000 seconds - five hours for one hour's work.
    expect(record.totalSeconds).toBe(3600);
    const summed = record.breakdowns.reduce((total, entry) => total + entry.seconds, 0);
    expect(summed).toBe(3600 * 5);
    expect(record.totalSeconds).not.toBe(summed);
  });

  test("each dimension independently sums to the grand total", () => {
    const record = normalizeDay(dayPayload);
    for (const dimension of ["LANGUAGE", "PROJECT", "EDITOR", "OPERATING_SYSTEM", "CATEGORY"]) {
      const total = record.breakdowns
        .filter((entry) => entry.dimension === dimension)
        .reduce((sum, entry) => sum + entry.seconds, 0);
      expect(total).toBe(3600);
    }
  });

  test("the provider's own date and timezone are kept verbatim", () => {
    const record = normalizeDay(dayPayload);
    expect(record.date).toBe("2026-12-09");
    expect(record.providerTimezone).toBe("Asia/Kolkata");
  });

  test("a day aggregated in another zone is NOT shifted", () => {
    const record = normalizeDay({
      ...dayPayload,
      range: { date: "2026-12-09", timezone: "America/New_York" },
    });
    // Tempting and wrong: 2026-12-09 in New York overlaps two IST days, and
    // the per-second detail needed to re-cut it is gone. Relabelling it would
    // state something false about when the work happened.
    expect(record.date).toBe("2026-12-09");
    expect(record.providerTimezone).toBe("America/New_York");
  });

  test("a zero-second day is a real record, not an absence", () => {
    const record = normalizeDay({
      grand_total: { total_seconds: 0 },
      range: { date: "2026-12-08", timezone: "Asia/Kolkata" },
      languages: [],
    });
    expect(record.totalSeconds).toBe(0);
    // No breakdown rows, but the day itself exists and will be stored.
    expect(record.breakdowns).toHaveLength(0);
  });

  test("zero-second breakdown entries are dropped", () => {
    const record = normalizeDay({
      ...dayPayload,
      languages: [
        { name: "TypeScript", total_seconds: 3600 },
        { name: "Rust", total_seconds: 0 },
      ],
    });
    expect(record.breakdowns.filter((entry) => entry.dimension === "LANGUAGE")).toHaveLength(1);
  });

  test("dependencies and machines are never collected", () => {
    const record = normalizeDay({
      ...dayPayload,
      dependencies: [{ name: "hono", total_seconds: 3600 }],
      machines: [{ name: "dev-laptop", total_seconds: 3600 }],
    } as never);
    const names = record.breakdowns.map((entry) => entry.name);
    expect(names).not.toContain("hono");
    expect(names).not.toContain("dev-laptop");
  });

  test("a missing total_seconds is schema drift, not zero", () => {
    // 0 is a meaningful value here, so defaulting would fabricate a measurement.
    expect(() =>
      WakaSummariesSchema.parse({ data: [{ grand_total: {}, range: { date: "2026-12-09" } }] }),
    ).toThrow();
  });

  test("an empty profile is a configuration error, not an empty account", () => {
    expect(() => normalizeProfile(WakaUserSchema.parse({ data: {} }))).toThrow(/no user object/i);
  });

  test("seconds are humanized only for presentation", () => {
    expect(humanizeSeconds(7245)).toEqual({ seconds: 7245, hours: 2, minutes: 0, text: "2h 0m" });
    expect(humanizeSeconds(1800)).toEqual({ seconds: 1800, hours: 0, minutes: 30, text: "30m" });
    expect(humanizeSeconds(0)).toEqual({ seconds: 0, hours: 0, minutes: 0, text: "0m" });
  });

  test("project is the restricted dimension", () => {
    expect(RESTRICTED_DIMENSIONS.has("PROJECT")).toBe(true);
    expect(RESTRICTED_DIMENSIONS.has("LANGUAGE")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Synchronisation
// ---------------------------------------------------------------------------

describe("synchronisation", () => {
  test("a full sync stores one revisable row per day with five dimensions", async () => {
    const result = await fullSync();
    expect(result.status).toBe("SUCCESS");

    const days = await prisma.codingDaySummary.findMany({
      where: { provider: "WAKATIME" },
      orderBy: { date: "asc" },
    });
    // The mock serves 2026-12-01..2026-12-10 (the plan window).
    expect(days.length).toBe(10);
    expect(days.map((row) => row.totalSeconds).reduce((a, b) => a + b, 0)).toBe(
      3_600 + 7_245 + 0 + 1_800 + 5_400,
    );

    const dimensions = await prisma.codingBreakdown.groupBy({
      by: ["dimension"],
      _count: { _all: true },
    });
    expect(dimensions.map((row) => row.dimension).sort()).toEqual([
      "CATEGORY",
      "EDITOR",
      "LANGUAGE",
      "OPERATING_SYSTEM",
      "PROJECT",
    ]);
  });

  test("a measured zero day is stored; it is not confused with no data", async () => {
    await fullSync();
    const zero = await prisma.codingDaySummary.findUnique({
      where: { provider_date: { provider: "WAKATIME", date: new Date("2026-12-08T00:00:00Z") } },
    });
    // The row exists and says 0. That is the whole point of requirement 4.
    expect(zero).not.toBeNull();
    expect(zero?.totalSeconds).toBe(0);
    expect(
      await prisma.codingBreakdown.count({ where: { summaryId: zero?.id ?? "" } }),
    ).toBe(0);
  });

  test("a zero day produces no activity event", async () => {
    await fullSync();
    const events = await prisma.activityEvent.findMany({
      where: { provider: "WAKATIME" },
      select: { localDate: true, quantity: true },
    });
    const dates = events.map((row) => row.localDate.toISOString().slice(0, 10));
    expect(dates).not.toContain("2026-12-08");
    // Seconds are the event quantity, so the unit survives into the feed.
    expect(events.every((row) => Number(row.quantity) > 0)).toBe(true);
  });

  test("re-syncing is idempotent", async () => {
    await fullSync();
    const snapshot = async () => ({
      days: await prisma.codingDaySummary.count({ where: { provider: "WAKATIME" } }),
      breakdowns: await prisma.codingBreakdown.count(),
      events: await prisma.activityEvent.count({ where: { provider: "WAKATIME" } }),
      metrics: await prisma.dailyMetric.count({ where: { provider: "WAKATIME" } }),
    });
    const before = await snapshot();
    await fullSync();
    expect(await snapshot()).toEqual(before);
  });

  test("a revised day REPLACES its value and records the revision", async () => {
    await fullSync();
    const first = await prisma.codingDaySummary.findUniqueOrThrow({
      where: { provider_date: { provider: "WAKATIME", date: new Date("2026-12-10T00:00:00Z") } },
    });
    expect(first.totalSeconds).toBe(3_600);
    expect(first.revisionCount).toBe(0);
    expect(first.previousTotalSeconds).toBeNull();

    // The day grows, as today's total does all day long.
    shared.mock.setSeconds("2026-12-10", 9_000);
    await incrementalSync();

    const second = await prisma.codingDaySummary.findUniqueOrThrow({
      where: { provider_date: { provider: "WAKATIME", date: new Date("2026-12-10T00:00:00Z") } },
    });
    // Replaced, not added to: 9000, never 12600.
    expect(second.totalSeconds).toBe(9_000);
    expect(second.revisionCount).toBe(1);
    expect(second.previousTotalSeconds).toBe(3_600);
    // One row for the day, not two.
    expect(
      await prisma.codingDaySummary.count({ where: { provider: "WAKATIME" } }),
    ).toBe(10);
  });

  test("a revised day's breakdowns are replaced, not accumulated", async () => {
    await fullSync();
    const summary = await prisma.codingDaySummary.findUniqueOrThrow({
      where: { provider_date: { provider: "WAKATIME", date: new Date("2026-12-10T00:00:00Z") } },
    });
    const before = await prisma.codingBreakdown.count({ where: { summaryId: summary.id } });

    shared.mock.setSeconds("2026-12-10", 9_000);
    await incrementalSync();

    const after = await prisma.codingBreakdown.aggregate({
      where: { summaryId: summary.id, dimension: "LANGUAGE" },
      _sum: { seconds: true },
      _count: { _all: true },
    });
    // Same row count, and the dimension still sums to the day's NEW total -
    // which is only true if the old rows were deleted rather than kept.
    expect(await prisma.codingBreakdown.count({ where: { summaryId: summary.id } })).toBe(before);
    expect(after._sum.seconds).toBe(9_000);
  });

  test("an incremental run re-reads the overlap window regardless of cursor", async () => {
    await fullSync();
    const calls = shared.mock.countCalls("/summaries");
    await incrementalSync();
    const added = shared.mock.countCalls("/summaries") - calls;
    // overlapDays = 3, chunkDays = 5, so exactly one chunk covers it.
    expect(added).toBe(1);
    const lastSummaryRequest = [...shared.mock.requests]
      .reverse()
      .find((request) => request.path.endsWith("/summaries"));
    expect(lastSummaryRequest?.query["start"]).toBe("2026-12-08");
    expect(lastSummaryRequest?.query["end"]).toBe("2026-12-10");
  });

  test("days outside the overlap window are marked finalized", async () => {
    await fullSync();
    const rows = await prisma.codingDaySummary.findMany({
      where: { provider: "WAKATIME" },
      orderBy: { date: "desc" },
      select: { date: true, isFinalized: true },
    });
    // overlapDays = 3, so 2026-12-08..10 stay open and older days are closed.
    const open = rows.filter((row) => !row.isFinalized).map((row) => row.date.toISOString().slice(0, 10));
    expect(open.sort()).toEqual(["2026-12-08", "2026-12-09", "2026-12-10"]);
    expect(rows.find((row) => row.date.toISOString().startsWith("2026-12-07"))?.isFinalized).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Retention window: measured, not assumed
// ---------------------------------------------------------------------------

describe("retention window", () => {
  test("the accessible window is measured and recorded as a limitation", async () => {
    const limited = harness({ earliestServed: "2026-12-01", accountEarliest: "2026-06-01" });
    await fullSync(limited);

    const coverage = await prisma.providerCoverage.findFirstOrThrow({
      where: { provider: "WAKATIME", capability: "daily_summaries" },
    });
    const limitations = coverage.limitations as Array<{ code: string; detail: string }>;
    const plan = limitations.find((entry) => entry.code === "PLAN_RESTRICTED");
    expect(plan).toBeDefined();
    // The MEASURED boundary, named explicitly - not a documented retention
    // period taken on faith.
    expect(plan?.detail).toMatch(/back to 2026-12-01/);
    expect(plan?.detail).toMatch(/measured, not\s+assumed/);
  });

  test("a different window is measured as a different number", async () => {
    // Nothing in the adapter hardcodes 14 days, so a 4-day window reports 4.
    const narrow = harness({ earliestServed: "2026-12-07", accountEarliest: "2026-06-01" });
    await fullSync(narrow);
    const coverage = await prisma.providerCoverage.findFirstOrThrow({
      where: { provider: "WAKATIME", capability: "daily_summaries" },
    });
    const limitations = coverage.limitations as Array<{ code: string; detail: string }>;
    expect(limitations.find((entry) => entry.code === "PLAN_RESTRICTED")?.detail).toMatch(
      /back to 2026-12-07/,
    );
  });

  test("the unreachable stretch becomes a coverage gap", async () => {
    const limited = harness({ earliestServed: "2026-12-01", accountEarliest: "2026-06-01" });
    await fullSync(limited);
    const gaps = await prisma.coverageGap.findMany({
      where: { provider: "WAKATIME", capability: "daily_summaries" },
    });
    expect(gaps).toHaveLength(1);
    expect(gaps[0]?.startDate.toISOString().slice(0, 10)).toBe("2026-06-01");
    expect(gaps[0]?.endDate.toISOString().slice(0, 10)).toBe("2026-11-30");
    expect(gaps[0]?.reason).toBe("PLAN_RESTRICTED");
  });

  test("without a known account start, zero days are NOT stored as measurements", async () => {
    // WakaTime zero-fills any range (F35), so a zero day is only meaningful
    // inside dates the account could have data for. With no floor to clamp to,
    // storing it would assert "measured no coding" about a date that may
    // predate the account entirely. A missing row reads as unknown; a stored 0
    // does not.
    const unknown = harness({
      accountEarliest: null,
      secondsByDate: { "2026-12-10": 3_600, "2026-12-09": 0, "2026-12-08": 0 },
      earliestServed: "2026-12-01",
    });
    await fullSync(unknown);

    const rows = await prisma.codingDaySummary.findMany({
      where: { provider: "WAKATIME" },
      orderBy: { date: "asc" },
    });
    // Only the day with real time survives.
    expect(rows.map((row) => row.date.toISOString().slice(0, 10))).toEqual(["2026-12-10"]);
    expect(rows[0]?.totalSeconds).toBe(3_600);

    const coverage = await prisma.providerCoverage.findFirstOrThrow({
      where: { provider: "WAKATIME", capability: "daily_summaries" },
    });
    expect(
      (coverage.limitations as Array<{ code: string }>).map((entry) => entry.code),
    ).toContain("PROVIDER_ZERO_FILLS_HISTORY");
  });

  test("with a known account start, zero days ARE stored as measurements", async () => {
    // The normal case: the floor keeps unmeasurable dates out, so a zero
    // inside the account's lifetime is a genuine "no coding that day".
    await fullSync();
    const zero = await prisma.codingDaySummary.findUnique({
      where: { provider_date: { provider: "WAKATIME", date: new Date("2026-12-08T00:00:00Z") } },
    });
    expect(zero?.totalSeconds).toBe(0);
  });

  test("the provider never requests dates before the account existed", async () => {
    const clamped = harness({ accountEarliest: "2026-12-05", earliestServed: "2026-11-01" });
    await fullSync(clamped);
    const requested = clamped.mock.requests
      .filter((request) => request.path.endsWith("/summaries"))
      .map((request) => request.query["start"] ?? "");
    expect(requested.length).toBeGreaterThan(0);
    // Nothing older than the account's own first day is even asked for.
    for (const start of requested) expect(start >= "2026-12-05").toBe(true);
  });

  test("no gap is claimed when the account start date is unknown", async () => {
    // Without a known account start there is nothing to assert is missing, and
    // an unbounded gap would be unresolvable noise.
    const unknown = harness({ earliestServed: "2026-12-01", accountEarliest: null });
    await fullSync(unknown);
    expect(
      await prisma.coverageGap.count({ where: { provider: "WAKATIME" } }),
    ).toBe(0);
  });

  test("the wall is detected whether it is a 402 or an empty range", async () => {
    const empty = harness({
      earliestServed: "2026-12-01",
      accountEarliest: "2026-06-01",
      planWallMode: "empty",
    });
    await fullSync(empty);
    const coverage = await prisma.providerCoverage.findFirstOrThrow({
      where: { provider: "WAKATIME", capability: "daily_summaries" },
    });
    expect(
      (coverage.limitations as Array<{ code: string }>).map((entry) => entry.code),
    ).toContain("PLAN_RESTRICTED");
  });

  test("stored days survive past the window the provider still serves", async () => {
    // Sync while 2026-12-01 is readable...
    await fullSync(harness({ earliestServed: "2026-12-01", accountEarliest: "2026-06-01" }));
    expect(
      await prisma.codingDaySummary.count({
        where: { provider: "WAKATIME", date: new Date("2026-12-01T00:00:00Z") },
      }),
    ).toBe(1);

    // ...then the window closes behind it (requirement 2).
    await fullSync(harness({ earliestServed: "2026-12-06", accountEarliest: "2026-06-01" }));
    const stillThere = await prisma.codingDaySummary.findUnique({
      where: { provider_date: { provider: "WAKATIME", date: new Date("2026-12-01T00:00:00Z") } },
    });
    expect(stillThere).not.toBeNull();
    expect(stillThere?.totalSeconds).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Timezone semantics
// ---------------------------------------------------------------------------

describe("timezone", () => {
  test("a mismatched account timezone is recorded, not corrected", async () => {
    const elsewhere = harness({ timezone: "America/New_York" });
    await fullSync(elsewhere);

    const coverage = await prisma.providerCoverage.findFirstOrThrow({
      where: { provider: "WAKATIME", capability: "daily_summaries" },
    });
    const limitations = coverage.limitations as Array<{ code: string; detail: string }>;
    const mismatch = limitations.find((entry) => entry.code === "PROVIDER_TIMEZONE_MISMATCH");
    expect(mismatch).toBeDefined();
    expect(mismatch?.detail).toMatch(/America\/New_York/);
    expect(mismatch?.detail).toMatch(/cannot be re-cut/i);

    // The dates themselves are untouched, and the zone is stored beside them.
    const row = await prisma.codingDaySummary.findFirstOrThrow({
      where: { provider: "WAKATIME" },
      orderBy: { date: "desc" },
    });
    expect(row.date.toISOString().slice(0, 10)).toBe("2026-12-10");
    expect(row.providerTimezone).toBe("America/New_York");
  });

  test("a matching timezone records no limitation", async () => {
    await fullSync();
    const coverage = await prisma.providerCoverage.findFirstOrThrow({
      where: { provider: "WAKATIME", capability: "daily_summaries" },
    });
    expect(
      (coverage.limitations as Array<{ code: string }>).map((entry) => entry.code),
    ).not.toContain("PROVIDER_TIMEZONE_MISMATCH");
  });
});

// ---------------------------------------------------------------------------
// Provider independence and privacy
// ---------------------------------------------------------------------------

describe("isolation", () => {
  test("a WakaTime sync leaves other providers untouched", async () => {
    await prisma.integration.upsert({
      where: { provider: "CODEFORCES" },
      update: {},
      create: { provider: "CODEFORCES", enabled: true, syncIntervalMinutes: 720 },
    });
    await prisma.problem.create({
      data: {
        provider: "CODEFORCES",
        externalId: "wk-isolation",
        title: "Untouched",
        difficulty: "HARD",
      },
    });
    const before = await prisma.problem.findMany({ where: { provider: "CODEFORCES" } });

    await fullSync();

    expect(await prisma.problem.findMany({ where: { provider: "CODEFORCES" } })).toEqual(before);
    await prisma.problem.deleteMany({ where: { externalId: "wk-isolation" } });
  });

  test("a WakaTime credential failure does not fail other providers", async () => {
    // Independence is a property of the engine: each provider runs its own
    // job, so a 403 here cannot abort a Codeforces run.
    const refused = harness({ refusePluginKey: true });
    const result = await fullSync(refused);
    expect(result.status).toBe("FAILED");
    const other = await prisma.syncJob.count({ where: { provider: { not: "WAKATIME" } } });
    expect(other).toBe(0);
    const integration = await prisma.integration.findUniqueOrThrow({
      where: { provider: "CODEFORCES" },
    });
    expect(integration.consecutiveFailures).toBe(0);
  });

  test("the account email is never stored", async () => {
    await fullSync();
    const integration = await prisma.integration.findUniqueOrThrow({
      where: { provider: "WAKATIME" },
    });
    // The mock serves an email, as the live API does. Not collecting it is
    // cheaper than redacting it everywhere afterwards.
    expect(JSON.stringify(integration.settings)).not.toContain("example.invalid/email");
    expect(JSON.stringify(integration.settings)).not.toContain("should-not-be-stored");
  });

  test("project names never reach the sync log", async () => {
    await fullSync();
    const logs = await prisma.syncLog.findMany({ where: { provider: "WAKATIME" } });
    const text = JSON.stringify(logs);
    expect(text).not.toContain("meapi");
    expect(text).not.toContain("scratch");
  });
});

// ---------------------------------------------------------------------------
// Enablement state (review item 2)
// ---------------------------------------------------------------------------

describe("enablement state", () => {
  test("never configured is distinguished from configuration removed", () => {
    expect(
      resolveEnablement({
        enabled: false,
        configuredAt: null,
        disabledByOwnerAt: null,
        configured: false,
      }).state,
    ).toBe("NEVER_CONFIGURED");

    expect(
      resolveEnablement({
        enabled: false,
        configuredAt: new Date("2026-06-01"),
        disabledByOwnerAt: null,
        configured: false,
      }).state,
    ).toBe("CONFIGURATION_REMOVED");
  });

  test("an explicit disable outranks present credentials", () => {
    const result = resolveEnablement({
      enabled: false,
      configuredAt: new Date("2026-06-01"),
      disabledByOwnerAt: new Date("2026-12-01"),
      configured: true,
    });
    expect(result.state).toBe("DISABLED_BY_OWNER");
    expect(result.schedulable).toBe(false);
  });

  test("a never-synced but configured provider is still ENABLED", () => {
    // The case the old lastSuccessfulSyncAt proxy got wrong in both
    // directions: no sync history, yet unambiguously enabled.
    const result = resolveEnablement({
      enabled: true,
      configuredAt: new Date("2026-12-10"),
      disabledByOwnerAt: null,
      configured: true,
    });
    expect(result.state).toBe("ENABLED");
    expect(result.schedulable).toBe(true);
    expect(result.reason).toBeNull();
  });

  test("an owner disable blocks even a MANUAL sync unless forced", async () => {
    await prisma.integration.update({
      where: { provider: "WAKATIME" },
      data: { enabled: false, disabledByOwnerAt: new Date("2026-12-01T00:00:00Z") },
    });
    const skipped = await fullSync();
    expect(skipped.status).toBe("SKIPPED");
    expect(skipped.skipReason).toBe("DISABLED");

    const forced = await shared.engine.run({
      provider: "WAKATIME",
      mode: "FULL_BACKFILL",
      trigger: "MANUAL",
      force: true,
    });
    expect(forced.status).toBe("SUCCESS");
  });
});

// ---------------------------------------------------------------------------
// HTTP API
// ---------------------------------------------------------------------------

describe("endpoints", () => {
  const { app } = createApp({ env, prisma, logger });

  async function get(path: string, key: string) {
    const response = await app.request(`http://localhost${path}`, { headers: authHeaders(key) });
    return { status: response.status, body: (await response.json()) as Record<string, any> };
  }

  test("/wakatime/stats reports seconds canonically with presentation alongside", async () => {
    await fullSync();
    const key = await createTestKey(prisma, { scopes: ["read:wakatime"], name: "wk-stats" });
    const { status, body } = await get("/api/v1/wakatime/stats", key.raw);

    expect(status).toBe(200);
    expect(body.data.stored.total.seconds).toBe(3_600 + 7_245 + 0 + 1_800 + 5_400);
    expect(body.data.stored.total.hours).toBe(5);
    expect(body.data.stored.total.text).toMatch(/^5h/);
    // Measured zeros are counted apart from days with activity.
    expect(body.data.stored.daysWithData).toBe(4);
    expect(body.data.stored.daysWithZeroActivity).toBe(6);
    expect(body.data.stored.bestDay.date).toBe("2026-12-09");
  });

  test("/wakatime/stats never presents coding time as productivity", async () => {
    await fullSync();
    const key = await createTestKey(prisma, { scopes: ["read:wakatime"], name: "wk-prod" });
    const { body } = await get("/api/v1/wakatime/stats", key.raw);
    expect(body.data.notAProductivityMetric).toMatch(/not a measure of productivity/i);
    expect(body.data.dimensionsAreAdditive).toBe(false);
  });

  test("/wakatime/stats withholds project names without the narrower scope", async () => {
    await fullSync();
    const plain = await createTestKey(prisma, { scopes: ["read:wakatime"], name: "wk-noproj" });
    const { body } = await get("/api/v1/wakatime/stats", plain.raw);
    expect(body.data.topProjects).toEqual([]);
    expect(body.data.projectsWithheldReason).toMatch(/read:wakatime:projects/);
    // Durations are not secret - only the names are.
    expect(body.data.stored.total.seconds).toBeGreaterThan(0);
  });

  test("/wakatime/stats includes project names with the narrower scope", async () => {
    await fullSync();
    const privileged = await createTestKey(prisma, {
      scopes: ["read:wakatime", "read:wakatime:projects"],
      name: "wk-proj",
    });
    const { body } = await get("/api/v1/wakatime/stats", privileged.raw);
    expect(body.data.topProjects.map((row: any) => row.name)).toContain("meapi");
    expect(body.data.projectsWithheldReason).toBeNull();
  });

  test("/wakatime/projects requires the narrower scope", async () => {
    await fullSync();
    const plain = await createTestKey(prisma, { scopes: ["read:wakatime"], name: "wk-p403" });
    expect((await get("/api/v1/wakatime/projects", plain.raw)).status).toBe(403);

    const privileged = await createTestKey(prisma, {
      scopes: ["read:wakatime:projects"],
      name: "wk-p200",
    });
    const { status, body } = await get("/api/v1/wakatime/projects", privileged.raw);
    expect(status).toBe(200);
    expect(body.data.entries.map((row: any) => row.name)).toContain("meapi");
  });

  test("each breakdown endpoint decomposes the same total", async () => {
    await fullSync();
    const key = await createTestKey(prisma, {
      scopes: ["read:wakatime", "read:wakatime:projects"],
      name: "wk-dims",
    });
    const paths = [
      "/api/v1/wakatime/languages",
      "/api/v1/wakatime/editors",
      "/api/v1/wakatime/operating-systems",
      "/api/v1/wakatime/categories",
      "/api/v1/wakatime/projects",
    ];
    for (const path of paths) {
      const { body } = await get(path, key.raw);
      // Every dimension decomposes the SAME grand total, and says so.
      expect(body.data.decomposes.seconds).toBe(3_600 + 7_245 + 0 + 1_800 + 5_400);
      expect(body.data.dimensionsAreAdditive).toBe(false);
      expect(body.data.note).toMatch(/summing across dimensions multiplies/i);
      const summed = body.data.entries.reduce(
        (total: number, row: any) => total + row.duration.seconds,
        0,
      );
      // Each one sums to the total on its own - which is exactly why adding
      // two dimensions together would double the real figure.
      expect(summed).toBe(body.data.decomposes.seconds);
    }
  });

  test("/wakatime/languages percentages are of the grand total", async () => {
    await fullSync();
    const key = await createTestKey(prisma, { scopes: ["read:wakatime"], name: "wk-lang" });
    const { body } = await get("/api/v1/wakatime/languages", key.raw);
    const typescript = body.data.entries.find((row: any) => row.name === "TypeScript");
    expect(typescript.percentOfTotal).toBeCloseTo(60, 0);
    expect(body.data.entries.reduce((sum: number, row: any) => sum + row.percentOfTotal, 0))
      .toBeCloseTo(100, 0);
  });

  test("/wakatime/daily exposes revisability", async () => {
    await fullSync();
    shared.mock.setSeconds("2026-12-10", 9_000);
    await incrementalSync();

    const key = await createTestKey(prisma, { scopes: ["read:wakatime"], name: "wk-daily" });
    const { body } = await get("/api/v1/wakatime/daily", key.raw);
    const today = body.data.days.find((row: any) => row.date === "2026-12-10");
    expect(today.duration.seconds).toBe(9_000);
    expect(today.revisionCount).toBe(1);
    expect(today.previousSeconds).toBe(3_600);
    expect(today.isFinalized).toBe(false);
    // And an older day is closed.
    expect(body.data.days.find((row: any) => row.date === "2026-12-06").isFinalized).toBe(true);
    expect(body.data.absentDatesAreUnknownNotZero).toBe(true);
  });

  test("/wakatime/profile reports both timezones so dates are interpretable", async () => {
    const elsewhere = harness({ timezone: "America/New_York" });
    await fullSync(elsewhere);
    const key = await createTestKey(prisma, { scopes: ["read:wakatime"], name: "wk-tz" });
    const { body } = await get("/api/v1/wakatime/profile", key.raw);
    expect(body.data.providerTimezone).toBe("America/New_York");
    expect(body.data.appTimezone).toBe("Asia/Kolkata");
    expect(body.data.timezoneMatchesApp).toBe(false);
  });

  test("never-synced WakaTime reports NEVER_SYNCED, not zero", async () => {
    const key = await createTestKey(prisma, { scopes: ["read:wakatime"], name: "wk-fresh" });
    const { body } = await get("/api/v1/wakatime/stats", key.raw);
    expect(body.data.lifetime.total).toBeNull();
    // Null, not 0: "nothing synced" is a different statement from "measured
    // no coding activity", and 0 seconds would assert the second.
    expect(body.data.stored.total).toBeNull();
    expect(body.data.stored.daysWithData).toBeNull();
    expect(body.data.stored.daysWithZeroActivity).toBeNull();
    expect(body.data.completeness.status).toBe("NEVER_SYNCED");
    expect(body.meta.freshness["wakatime"].status).toBe("NEVER_SYNCED");
  });

  test("a key without read:wakatime gets 403", async () => {
    const key = await createTestKey(prisma, { scopes: ["read:github"], name: "wk-noscope" });
    expect((await get("/api/v1/wakatime/stats", key.raw)).status).toBe(403);
  });

  test("/integrations reports the enablement state, not just a boolean", async () => {
    await prisma.integration.update({
      where: { provider: "WAKATIME" },
      data: { enabled: false, disabledByOwnerAt: new Date("2026-12-01T00:00:00Z") },
    });
    const key = await createTestKey(prisma, {
      scopes: ["read:all", "read:system"],
      name: "wk-integ",
    });
    const { body } = await get("/api/v1/integrations", key.raw);
    const wakatime = body.data.find((row: any) => row.provider === "WAKATIME");
    expect(wakatime.state).toBe("DISABLED_BY_OWNER");
    expect(wakatime.schedulable).toBe(false);
    expect(wakatime.stateReason).toMatch(/disabled by the owner/i);
  });

  test("/integrations never lets an empty gap list imply complete history", async () => {
    await fullSync();
    const key = await createTestKey(prisma, {
      scopes: ["read:all", "read:system"],
      name: "wk-gapcaveat",
    });
    const { body } = await get("/api/v1/integrations", key.raw);
    for (const row of body.data) {
      // Zero recorded gaps is the normal state and proves nothing: a gap is
      // only recorded where something was DETECTED as missing, and detection
      // depends on the provider admitting it.
      expect(row.gapsProveCompleteness).toBe(false);
    }
    // And the converse: the real signal lives in the limitations, which say
    // what is unknowable regardless of how many gaps happen to be recorded.
    const wakatime = body.data.find((row: any) => row.provider === "WAKATIME");
    expect(wakatime.freshness.coverage.limitations.map((l: any) => l.code)).toContain(
      "PROVIDER_ZERO_FILLS_HISTORY",
    );

    // Codeforces has no recorded gaps here, and that still proves nothing -
    // which is exactly the inference the flag exists to block.
    const codeforces = body.data.find((row: any) => row.provider === "CODEFORCES");
    expect(codeforces.coverageGaps).toEqual([]);
    expect(codeforces.gapsProveCompleteness).toBe(false);
  });
});
