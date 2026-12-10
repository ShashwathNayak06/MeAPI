/**
 * LeetCode provider: normalisation, sync, idempotency and API.
 *
 * The tests that matter most here are the honesty ones. LeetCode exposes
 * lifetime totals and a 20-entry window onto recent accepted submissions, and
 * almost every way of getting this provider wrong is a way of presenting one
 * as the other:
 *   - reporting 20 stored rows as "20 problems solved" (real answer: 229)
 *   - computing an acceptance rate from accepted submissions alone (always 1)
 *   - mapping a never-competed user's null rating to 0
 *   - claiming coverage of a 90-day window the window never reached
 *   - merging a LeetCode problem with a Codeforces one of the same title
 *
 * Each of those has a test below. Like Codeforces, this provider adds NO sync
 * code - it runs on the same engine.
 */
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { createApp } from "../../src/app.ts";
import { createPrismaClient } from "../../src/db/client.ts";
import { createSilentLogger } from "../../src/lib/logger.ts";
import { LeetCodeClient } from "../../src/providers/leetcode/client.ts";
import {
  lifetimeAcceptanceRate,
  normalizeContests,
  normalizeProfile,
  normalizeRecentSubmissions,
  normalizeTopics,
} from "../../src/providers/leetcode/normalize.ts";
import {
  createLeetCodeProvider,
  RECENT_WINDOW_SIZE,
} from "../../src/providers/leetcode/provider.ts";
import { LcProfileSchema } from "../../src/providers/leetcode/schemas.ts";
import { clearRegistryForTesting, registerProvider } from "../../src/providers/registry.ts";
import { recordLimitation, recordObservationWindowGap } from "../../src/sync/coverage.ts";
import { SyncEngine } from "../../src/sync/engine.ts";
import { authHeaders, createTestKey, deleteTestKeys, loadTestEnv } from "../helpers/app.ts";
import { assertTestDatabase } from "../helpers/database-guard.ts";
import {
  createLeetCodeMock,
  LC_WINDOW_CAP,
  makeRecentSubmission,
  type LcMockScenario,
} from "../helpers/leetcode-mock.ts";

const USERNAME = "mock-user";
const env = loadTestEnv({ LEETCODE_USERNAME: USERNAME });
const logger = createSilentLogger();
const prisma = createPrismaClient({ databaseUrl: env.DATABASE_URL });

function harness(scenario: LcMockScenario = {}, maxAttempts = 1) {
  const mock = createLeetCodeMock(scenario);
  const client = new LeetCodeClient({
    fetchImpl: mock.fetchImpl,
    // No real waiting: the live client spaces requests 1.2s apart.
    sleep: async () => undefined,
    minIntervalMs: 0,
  });

  const register = (): void => {
    clearRegistryForTesting();
    registerProvider(
      createLeetCodeProvider({
        username: USERNAME,
        client,
        timeZone: "Asia/Kolkata",
        onLimitation: async (capability, limitation) => {
          await recordLimitation(prisma, "LEETCODE", capability, limitation).catch(
            () => undefined,
          );
        },
        onWindowSaturated: async (window) => {
          await recordObservationWindowGap(prisma, "LEETCODE", "recent_submissions", {
            ...window,
            reason: "NOT_SUPPORTED_BY_PROVIDER",
          }).catch(() => undefined);
        },
        countKnownSubmissions: async (externalIds) =>
          prisma.problemSubmission.count({
            where: { provider: "LEETCODE", externalId: { in: [...externalIds] } },
          }),
        listProblemsNeedingMetadata: async () => {
          const rows = await prisma.problem.findMany({
            where: { provider: "LEETCODE", difficulty: "UNKNOWN" },
            select: { externalId: true },
            take: 25,
          });
          return rows.map((row) => row.externalId);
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
    maxAttempts,
    env: { LEETCODE_USERNAME: USERNAME },
    sleep: async () => undefined,
  });

  return { mock, engine, register };
}

async function reset(): Promise<void> {
  await assertTestDatabase(prisma);
  await prisma.$executeRawUnsafe(`
    TRUNCATE TABLE problem_submissions, problem_tags, problems, tags,
      contest_participations, contests, activity_events, metric_snapshots,
      provider_coverage, coverage_gaps, sync_logs, sync_jobs
    RESTART IDENTITY CASCADE
  `);
  await prisma.integration.upsert({
    where: { provider: "LEETCODE" },
    update: {
      enabled: true,
      externalUsername: USERNAME,
      lastSuccessfulSyncAt: null,
      consecutiveFailures: 0,
      backoffUntil: null,
      settings: {},
    },
    create: {
      provider: "LEETCODE",
      enabled: true,
      externalUsername: USERNAME,
      syncIntervalMinutes: 720,
    },
  });
}

let shared = harness();

beforeEach(async () => {
  shared.register();
  await reset();
});

afterAll(async () => {
  await deleteTestKeys(prisma);
  await prisma.$disconnect();
});

const fullSync = (h = shared) =>
  h.engine.run({ provider: "LEETCODE", mode: "FULL_BACKFILL", trigger: "MANUAL" });

/** A `@db.Date` column as YYYY-MM-DD. */
const dbDate = (value: Date | null): string | null =>
  value === null ? null : value.toISOString().slice(0, 10);

// ---------------------------------------------------------------------------
// Pure normalisation
// ---------------------------------------------------------------------------

describe("normalisation", () => {
  const profilePayload = {
    matchedUser: {
      username: USERNAME,
      profile: { ranking: 756_919 },
      submitStatsGlobal: {
        acSubmissionNum: [
          { difficulty: "All" as const, count: 229, submissions: 409 },
          { difficulty: "Easy" as const, count: 112, submissions: 190 },
        ],
      },
      submitStats: {
        totalSubmissionNum: [{ difficulty: "All" as const, count: 251, submissions: 631 }],
      },
    },
  };

  test("unique problems solved and accepted submissions stay separate numbers", () => {
    const record = normalizeProfile(LcProfileSchema.parse(profilePayload), USERNAME);
    // `count` is problems, `submissions` is accepted submissions. Treating
    // either as the other inflates or deflates the headline figure.
    expect(record.solvedByDifficulty["All"]?.solved).toBe(229);
    expect(record.solvedByDifficulty["All"]?.acceptedSubmissions).toBe(409);
    expect(record.attemptedTotal).toBe(251);
    expect(record.totalSubmissions).toBe(631);
  });

  test("acceptance rate uses total submissions as the denominator", () => {
    const record = normalizeProfile(LcProfileSchema.parse(profilePayload), USERNAME);
    // 409 accepted / 631 total. NOT 409/409.
    expect(lifetimeAcceptanceRate(record)).toBeCloseTo(409 / 631, 4);
  });

  test("acceptance rate is null when no denominator is available", () => {
    const withoutTotals = {
      matchedUser: { ...profilePayload.matchedUser, submitStats: null },
    };
    const record = normalizeProfile(LcProfileSchema.parse(withoutTotals), USERNAME);
    expect(record.totalSubmissions).toBeNull();
    // The honest answer is "unknown", not 1.0.
    expect(lifetimeAcceptanceRate(record)).toBeNull();
  });

  test("ranking 0 becomes null, because 0 would read as the best rank", () => {
    const unranked = {
      matchedUser: { ...profilePayload.matchedUser, profile: { ranking: 0 } },
    };
    expect(normalizeProfile(LcProfileSchema.parse(unranked), USERNAME).ranking).toBeNull();
  });

  test("an unknown username is an error, never zero activity", () => {
    expect(() =>
      normalizeProfile(LcProfileSchema.parse({ matchedUser: null }), USERNAME),
    ).toThrow(/no user/i);
  });

  test("a never-competed user gets null rating, not 0", () => {
    const records = normalizeContests(
      { userContestRanking: null, userContestRankingHistory: null },
      "Asia/Kolkata",
    );
    expect(records.summary.rating).toBeNull();
    expect(records.summary.globalRanking).toBeNull();
    expect(records.summary.attendedContestsCount).toBe(0);
    expect(records.contests).toHaveLength(0);
  });

  test("contests the user did not attend are not participation", () => {
    const records = normalizeContests(
      {
        userContestRanking: {
          attendedContestsCount: 1,
          rating: 1435.121,
          globalRanking: 609_203,
          totalParticipants: 1_780_000,
          topPercentage: 68.46,
        },
        userContestRankingHistory: [
          {
            attended: true,
            problemsSolved: 2,
            totalProblems: 4,
            rating: 1478.89,
            ranking: 12_345,
            contest: { title: "Weekly Contest 401", startTime: 1_781_000_000 },
          },
          {
            attended: false,
            problemsSolved: 0,
            totalProblems: 4,
            rating: 1478.89,
            ranking: null,
            contest: { title: "Weekly Contest 402", startTime: 1_781_600_000 },
          },
        ],
      },
      "Asia/Kolkata",
    );
    expect(records.contests).toHaveLength(1);
    expect(records.contests[0]?.title).toBe("Weekly Contest 401");
  });

  test("submission timestamps are epoch seconds in a string, bucketed in IST", () => {
    // 2026-11-20 18:35Z is already 2026-11-21 in Asia/Kolkata.
    const seconds = Math.floor(Date.UTC(2026, 10, 20, 18, 35, 0) / 1000);
    const records = normalizeRecentSubmissions(
      {
        recentAcSubmissionList: [
          { id: "1", title: "Two Sum", titleSlug: "two-sum", timestamp: String(seconds) },
        ],
      },
      "Asia/Kolkata",
    );
    expect(records[0]?.localDate).toBe("2026-11-21");
    expect(records[0]?.submittedAt.toISOString()).toBe("2026-11-20T18:35:00.000Z");
  });

  test("topic counts are flattened across all three bands", () => {
    const topics = normalizeTopics(
      {
        matchedUser: {
          tagProblemCounts: {
            fundamental: [{ tagName: "Array", tagSlug: "array", problemsSolved: 120 }],
            intermediate: [{ tagName: "Graph", tagSlug: "graph", problemsSolved: 12 }],
            advanced: [],
          },
        },
      },
      USERNAME,
    );
    expect(topics.map((topic) => topic.tagSlug)).toEqual(["array", "graph"]);
    expect(topics[0]?.band).toBe("fundamental");
  });

  test("a missing required field is a schema error, not a default", () => {
    // LeetCode's GraphQL is undocumented and can change without notice; the
    // failure mode must be loud rather than a fabricated username.
    expect(() =>
      LcProfileSchema.parse({ matchedUser: { profile: null, submitStatsGlobal: null } }),
    ).toThrow();
  });
});

// ---------------------------------------------------------------------------
// Synchronisation
// ---------------------------------------------------------------------------

describe("synchronisation", () => {
  test("a full sync stores lifetime snapshots, contests, topics and the window", async () => {
    const result = await fullSync();
    expect(result.status).toBe("SUCCESS");

    const solved = await prisma.metricSnapshot.findFirst({
      where: { provider: "LEETCODE", metricKey: "leetcode.solved.unique" },
    });
    expect(Number(solved?.value)).toBe(229);

    const submissions = await prisma.problemSubmission.count({
      where: { provider: "LEETCODE" },
    });
    expect(submissions).toBe(LC_WINDOW_CAP);

    // Attended contests only: the mock serves three, one not attended.
    const participations = await prisma.contestParticipation.count({
      where: { provider: "LEETCODE" },
    });
    expect(participations).toBe(2);

    const tags = await prisma.tag.count({ where: { provider: "LEETCODE" } });
    expect(tags).toBeGreaterThanOrEqual(6);
  });

  test("stored submission count is NOT the lifetime solved count", async () => {
    await fullSync();
    const stored = await prisma.problemSubmission.count({ where: { provider: "LEETCODE" } });
    const lifetime = await prisma.metricSnapshot.findFirst({
      where: { provider: "LEETCODE", metricKey: "leetcode.solved.unique" },
    });
    // 20 observed vs 229 lifetime. These must never be conflated.
    expect(stored).toBe(20);
    expect(Number(lifetime?.value)).toBe(229);
    expect(stored).not.toBe(Number(lifetime?.value));
  });

  test("re-syncing is idempotent - no duplicate rows", async () => {
    await fullSync();
    const first = {
      submissions: await prisma.problemSubmission.count({ where: { provider: "LEETCODE" } }),
      problems: await prisma.problem.count({ where: { provider: "LEETCODE" } }),
      participations: await prisma.contestParticipation.count({ where: { provider: "LEETCODE" } }),
      events: await prisma.activityEvent.count({ where: { provider: "LEETCODE" } }),
      snapshots: await prisma.metricSnapshot.count({ where: { provider: "LEETCODE" } }),
    };

    await fullSync();
    expect({
      submissions: await prisma.problemSubmission.count({ where: { provider: "LEETCODE" } }),
      problems: await prisma.problem.count({ where: { provider: "LEETCODE" } }),
      participations: await prisma.contestParticipation.count({ where: { provider: "LEETCODE" } }),
      events: await prisma.activityEvent.count({ where: { provider: "LEETCODE" } }),
      snapshots: await prisma.metricSnapshot.count({ where: { provider: "LEETCODE" } }),
    }).toEqual(first);
  });

  test("previously observed submissions survive a window that moved on", async () => {
    await fullSync();
    const originalIds = (
      await prisma.problemSubmission.findMany({
        where: { provider: "LEETCODE" },
        select: { externalId: true },
      })
    ).map((row) => row.externalId);
    expect(originalIds).toHaveLength(LC_WINDOW_CAP);

    // The window now shows 20 entirely different, newer submissions.
    const moved = harness({
      recentOverride: Array.from({ length: LC_WINDOW_CAP }, (_unused, index) => ({
        id: String(1_900_000_000 + index),
        title: `Later Problem ${index}`,
        titleSlug: `later-problem-${index}`,
        timestamp: String(Math.floor(Date.UTC(2026, 11, 20 - index, 12, 0, 0) / 1000)),
      })),
    });
    await fullSync(moved);

    // Nothing is deleted: the store only ever accrues.
    const after = await prisma.problemSubmission.count({ where: { provider: "LEETCODE" } });
    expect(after).toBe(LC_WINDOW_CAP * 2);
    const stillThere = await prisma.problemSubmission.count({
      where: { provider: "LEETCODE", externalId: { in: originalIds } },
    });
    expect(stillThere).toBe(LC_WINDOW_CAP);
  });

  test("a first sync records NO gap - there is no interval to have lost", async () => {
    await fullSync();
    // Nothing was synced before, so no stretch BETWEEN syncs exists. What is
    // unreachable (everything before the window) is permanent and is stated as
    // a limitation instead - see the coverage test below.
    expect(
      await prisma.coverageGap.count({
        where: { provider: "LEETCODE", capability: "recent_submissions" },
      }),
    ).toBe(0);
  });

  test("a turned-over window gaps the days BETWEEN syncs, not the window itself", async () => {
    // First sync observes 2026-11-12 .. 2026-12-01 (20 daily submissions).
    await fullSync();
    const first = await prisma.providerCoverage.findFirstOrThrow({
      where: { provider: "LEETCODE", capability: "recent_submissions" },
    });
    expect(dbDate(first.latestSyncedDate)).toBe("2026-12-01");

    // The window now shows 2026-12-11 .. 2026-12-30, with no overlap.
    const moved = harness({
      recentOverride: Array.from({ length: LC_WINDOW_CAP }, (_unused, index) => ({
        id: String(1_900_000_000 + index),
        title: `Later Problem ${index}`,
        titleSlug: `later-problem-${index}`,
        timestamp: String(Math.floor(Date.UTC(2026, 11, 30 - index, 12, 0, 0) / 1000)),
      })),
    });
    await fullSync(moved);

    const gaps = await prisma.coverageGap.findMany({
      where: { provider: "LEETCODE", capability: "recent_submissions" },
    });
    expect(gaps).toHaveLength(1);
    // 2026-12-02 .. 2026-12-10: the days neither window could see. NOT the
    // window's own range - a gap subtracts from coverage, so recording the
    // observed dates would make the API report held data as missing.
    expect(dbDate(gaps[0]?.startDate ?? null)).toBe("2026-12-02");
    expect(dbDate(gaps[0]?.endDate ?? null)).toBe("2026-12-10");
    expect(gaps[0]?.detail).toMatch(/turned over completely/i);
  });

  test("a turned-over window that is date-contiguous records a limitation, not a gap", async () => {
    await fullSync(); // observes through 2026-12-01

    // All 20 entries are new, but they land on 2026-12-01 and 2026-12-02, so no
    // whole calendar day is unaccounted for - only within-day loss is possible.
    const sameDay = harness({
      recentOverride: Array.from({ length: LC_WINDOW_CAP }, (_unused, index) => ({
        id: String(1_950_000_000 + index),
        title: `Burst Problem ${index}`,
        titleSlug: `burst-problem-${index}`,
        timestamp: String(
          Math.floor(Date.UTC(2026, 11, index < 10 ? 1 : 2, 8, index, 0) / 1000),
        ),
      })),
    });
    await fullSync(sameDay);

    expect(
      await prisma.coverageGap.count({
        where: { provider: "LEETCODE", capability: "recent_submissions" },
      }),
    ).toBe(0);
    const coverage = await prisma.providerCoverage.findFirstOrThrow({
      where: { provider: "LEETCODE", capability: "recent_submissions" },
    });
    const codes = (coverage.limitations as Array<{ code: string }>).map((item) => item.code);
    expect(codes).toContain("SEARCH_WINDOW_SATURATED");
  });

  test("an overlapping window records no gap", async () => {
    await fullSync();

    // 19 of the 20 entries are ones we already hold, so the window still
    // reaches back into known data and nothing fell through.
    const overlapping = harness({
      recentOverride: [
        {
          id: "1999999999",
          title: "Brand New",
          titleSlug: "brand-new",
          timestamp: String(Math.floor(Date.UTC(2026, 11, 2, 12, 0, 0) / 1000)),
        },
        ...Array.from({ length: LC_WINDOW_CAP - 1 }, (_unused, index) =>
          makeRecentSubmission(index),
        ),
      ],
    });
    await fullSync(overlapping);

    expect(
      await prisma.coverageGap.count({
        where: { provider: "LEETCODE", capability: "recent_submissions" },
      }),
    ).toBe(0);
  });

  test("the window capability never claims to cover the requested range", async () => {
    await fullSync();
    const coverage = await prisma.providerCoverage.findFirst({
      where: { provider: "LEETCODE", capability: "recent_submissions" },
    });
    // Observed dates come from the data actually seen, and the limitation is
    // recorded permanently. A 90-day request cannot make this complete.
    const limitations = (coverage?.limitations ?? []) as Array<{ code: string }>;
    expect(limitations.map((item) => item.code)).toContain("RECENT_ONLY_NO_BACKFILL");
  });

  test("the profile capability does cover its window", async () => {
    await fullSync();
    const coverage = await prisma.providerCoverage.findFirst({
      where: { provider: "LEETCODE", capability: "profile" },
    });
    expect(coverage?.earliestSyncedDate).not.toBeNull();
    expect(coverage?.backfillCompleted).toBe(true);
  });

  test("a wrong username fails terminally and is not retried", async () => {
    const unknown = harness({ unknownUser: true }, 3);
    const result = await fullSync(unknown);
    expect(result.status).toBe("FAILED");
    // NOT_FOUND is terminal: retrying a username that does not exist cannot
    // succeed, and burning three attempts on it only delays the report.
    expect(unknown.mock.countCalls("MeApiProfile")).toBe(1);
  });

  test("a GraphQL error arriving with HTTP 200 is still a failure", async () => {
    const broken = harness({
      graphqlErrors: { operation: "MeApiProfile", times: 5, message: "Something went wrong" },
    });
    const result = await fullSync(broken);
    // HTTP 200 + `errors` must never read as success. `profile` is
    // identity-critical, so its failure fails the run outright.
    expect(result.status).toBe("FAILED");
    const profile = result.capabilities.find((outcome) => outcome.capability === "profile");
    expect(profile?.ok).toBe(false);
    // Undocumented GraphQL that changed shape is drift, and drift is terminal.
    expect(profile?.errorKind).toBe("SCHEMA_DRIFT");
    // The failure is recorded against the capability that caused it, with the
    // classification attached, so GET /sync/jobs/{id} explains the FAILED run.
    const log = await prisma.syncLog.findFirst({
      where: { provider: "LEETCODE", level: "ERROR", step: "profile" },
      orderBy: { createdAt: "desc" },
    });
    expect((log?.meta as { kind?: string } | null)?.kind).toBe("SCHEMA_DRIFT");

    const integration = await prisma.integration.findUnique({ where: { provider: "LEETCODE" } });
    expect(integration?.lastErrorMessage).toMatch(/SCHEMA_DRIFT/);
    expect(integration?.consecutiveFailures).toBeGreaterThan(0);
  });

  test("a failure in a non-identity capability is PARTIAL_SUCCESS, not FAILED", async () => {
    const broken = harness({
      graphqlErrors: { operation: "MeApiTopics", times: 5, message: "Something went wrong" },
    });
    const result = await fullSync(broken);
    // Topics failing loses one aggregate; the profile and submissions it did
    // collect are genuinely stored, so "mostly fine" is the accurate report.
    expect(result.status).toBe("PARTIAL_SUCCESS");
    expect(
      await prisma.metricSnapshot.count({
        where: { provider: "LEETCODE", metricKey: "leetcode.solved.unique" },
      }),
    ).toBe(1);
  });

  test("a 403 is terminal - no attempt to work around bot protection", async () => {
    const blocked = harness({ httpStatus: { operation: "MeApiProfile", times: 5, status: 403 } }, 3);
    const result = await fullSync(blocked);
    expect(result.status).toBe("FAILED");
    expect(blocked.mock.countCalls("MeApiProfile")).toBe(1);
  });

  test("contest rating snapshots stay null-free rather than zero-filled", async () => {
    const none = harness({ noContests: true });
    await fullSync(none);
    // No rating was reported, so no snapshot row exists at all. An absent row
    // is "unknown"; a row holding 0 would be a fabricated measurement.
    expect(
      await prisma.metricSnapshot.count({
        where: { provider: "LEETCODE", metricKey: "leetcode.contest.rating" },
      }),
    ).toBe(0);
    expect(
      await prisma.contestParticipation.count({ where: { provider: "LEETCODE" } }),
    ).toBe(0);
  });

  test("the window cap is respected even when more are requested", async () => {
    const greedy = harness({ recentCount: 500 });
    await fullSync(greedy);
    expect(
      await prisma.problemSubmission.count({ where: { provider: "LEETCODE" } }),
    ).toBe(RECENT_WINDOW_SIZE);
  });
});

// ---------------------------------------------------------------------------
// Cross-provider isolation
// ---------------------------------------------------------------------------

describe("cross-provider isolation", () => {
  test("a same-titled problem on another judge stays a separate row", async () => {
    // Codeforces also has a problem called "Mock Problem 1". Identity is
    // (provider, externalId), so titles can never merge the two.
    await prisma.problem.create({
      data: {
        provider: "CODEFORCES",
        externalId: "1800-A",
        title: "Mock Problem 1",
        difficulty: "UNKNOWN",
      },
    });

    await fullSync();

    const byTitle = await prisma.problem.findMany({ where: { title: "Mock Problem 1" } });
    expect(byTitle).toHaveLength(2);
    expect(new Set(byTitle.map((row) => row.provider))).toEqual(
      new Set(["CODEFORCES", "LEETCODE"]),
    );
  });

  test("a LeetCode sync leaves other providers' rows untouched", async () => {
    await prisma.integration.upsert({
      where: { provider: "CODEFORCES" },
      update: {},
      create: { provider: "CODEFORCES", enabled: true, syncIntervalMinutes: 720 },
    });
    await prisma.problem.create({
      data: {
        provider: "CODEFORCES",
        externalId: "2286-H",
        title: "Unique Occurrences",
        difficulty: "HARD",
      },
    });
    const before = await prisma.problem.findMany({ where: { provider: "CODEFORCES" } });

    await fullSync();

    expect(await prisma.problem.findMany({ where: { provider: "CODEFORCES" } })).toEqual(before);
  });
});

// ---------------------------------------------------------------------------
// HTTP API
// ---------------------------------------------------------------------------

describe("endpoints", () => {
  const { app } = createApp({ env, prisma, logger });

  async function get(path: string, key: string) {
    const response = await app.request(`http://localhost${path}`, {
      headers: authHeaders(key),
    });
    return { status: response.status, body: (await response.json()) as Record<string, any> };
  }

  test("/leetcode/stats labels lifetime and locally observed separately", async () => {
    await fullSync();
    const key = await createTestKey(prisma, { scopes: ["read:leetcode"], name: "lc-stats" });
    const { status, body } = await get("/api/v1/leetcode/stats", key.raw);

    expect(status).toBe(200);
    expect(body.data.lifetime.solvedUnique).toBe(229);
    expect(body.data.lifetime.acceptedSubmissions).toBe(409);
    expect(body.data.lifetime.totalSubmissions).toBe(631);
    // The lifetime rate has a real denominator...
    expect(body.data.lifetime.acceptanceRate).toBeCloseTo(409 / 631, 3);
    // ...and the observed block has none, so it must be null, not 1.
    expect(body.data.locallyObserved.acceptedSubmissions).toBe(20);
    expect(body.data.locallyObserved.acceptanceRate).toBeNull();
    expect(body.data.locallyObserved.caveat).toMatch(/not a lifetime total/i);
  });

  test("/leetcode/stats reports null contest rating for a non-participant", async () => {
    const none = harness({ noContests: true });
    await fullSync(none);
    const key = await createTestKey(prisma, { scopes: ["read:leetcode"], name: "lc-nc" });
    const { body } = await get("/api/v1/leetcode/stats", key.raw);
    expect(body.data.contest.rating).toBeNull();
    expect(body.data.contest.globalRanking).toBeNull();
  });

  test("/leetcode/submissions marks itself an observation window", async () => {
    await fullSync();
    const key = await createTestKey(prisma, { scopes: ["read:leetcode"], name: "lc-subs" });
    const { body } = await get("/api/v1/leetcode/submissions", key.raw);
    expect(body.data.submissions).toHaveLength(20);
    expect(body.data.completeness.isObservationWindow).toBe(true);
    // The shared completeness vocabulary, not a provider-specific one.
    expect(["OK", "PARTIAL", "NO_ACTIVITY"]).toContain(body.data.completeness.status);
    expect(body.data.completeness.note).toMatch(/at most 20/i);
  });

  test("/leetcode/topics states that tags do not partition the total", async () => {
    await fullSync();
    const key = await createTestKey(prisma, { scopes: ["read:leetcode"], name: "lc-topics" });
    const { body } = await get("/api/v1/leetcode/topics", key.raw);
    expect(body.data.topics.length).toBeGreaterThan(0);
    expect(body.data.topics[0].solved).toBeGreaterThanOrEqual(body.data.topics[1].solved);
    expect(body.data.note).toMatch(/several tags/i);
  });

  test("/leetcode/contests lists only attended contests", async () => {
    await fullSync();
    const key = await createTestKey(prisma, { scopes: ["read:leetcode"], name: "lc-contests" });
    const { body } = await get("/api/v1/leetcode/contests", key.raw);
    expect(body.data.contests).toHaveLength(2);
    expect(body.data.current.rating).toBeCloseTo(1435.121, 3);
    // Fractional per-contest ratings survive the Int column: rounding the
    // progression to whole points would lose real rating movement, and would
    // leave the last history point disagreeing with `current.rating`.
    expect(body.data.contests[1].rating).toBeCloseTo(1435.121, 3);
    expect(body.data.contests[0].rating).toBeCloseTo(1478.89, 2);
  });

  test("/leetcode/profile serves stored data with no outbound call", async () => {
    await fullSync();
    const calls = shared.mock.requests.length;
    const key = await createTestKey(prisma, { scopes: ["read:leetcode"], name: "lc-prof" });
    const { body } = await get("/api/v1/leetcode/profile", key.raw);
    expect(body.data.username).toBe(USERNAME);
    expect(body.data.globalRanking).toBe(756_919);
    // Reads never touch LeetCode: the API keeps answering when it is down.
    expect(shared.mock.requests.length).toBe(calls);
  });

  test("a key without read:leetcode gets 403", async () => {
    const key = await createTestKey(prisma, { scopes: ["read:github"], name: "lc-noscope" });
    const { status } = await get("/api/v1/leetcode/stats", key.raw);
    expect(status).toBe(403);
  });

  test("never-synced LeetCode reports NEVER_SYNCED, not zero", async () => {
    const key = await createTestKey(prisma, { scopes: ["read:leetcode"], name: "lc-fresh" });
    const { body } = await get("/api/v1/leetcode/stats", key.raw);
    // No sync has run, so there is no measurement - nulls, not zeros.
    expect(body.data.lifetime.solvedUnique).toBeNull();
    expect(body.data.lifetime.acceptanceRate).toBeNull();
    // "No measurement yet" is a distinct state from "measured zero".
    expect(body.data.completeness.status).toBe("NEVER_SYNCED");
    expect(body.meta.freshness["leetcode"].status).toBe("NEVER_SYNCED");
  });
});
