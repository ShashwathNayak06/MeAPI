/**
 * Codeforces provider: normalisation, sync, idempotency and API.
 *
 * Runs on the SAME engine as GitHub - no sync code was added for this
 * provider, which is the property these tests are really checking.
 */
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { createApp } from "../../src/app.ts";
import { createPrismaClient } from "../../src/db/client.ts";
import { createSilentLogger } from "../../src/lib/logger.ts";
import { CodeforcesClient } from "../../src/providers/codeforces/client.ts";
import {
  mapVerdict,
  normalizeProfile,
  normalizeSubmission,
  problemExternalId,
} from "../../src/providers/codeforces/normalize.ts";
import { createCodeforcesProvider } from "../../src/providers/codeforces/provider.ts";
import { clearRegistryForTesting, registerProvider } from "../../src/providers/registry.ts";
import { recordLimitation } from "../../src/sync/coverage.ts";
import { SyncEngine } from "../../src/sync/engine.ts";
import { SyncRunner } from "../../src/sync/runner.ts";
import { authHeaders, createTestKey, deleteTestKeys, loadTestEnv } from "../helpers/app.ts";
import { assertTestDatabase } from "../helpers/database-guard.ts";
import { createCodeforcesMock, type CfMockScenario } from "../helpers/codeforces-mock.ts";

const HANDLE = "test-handle";
const env = loadTestEnv({ CODEFORCES_HANDLE: HANDLE });
const logger = createSilentLogger();
const prisma = createPrismaClient({ databaseUrl: env.DATABASE_URL });

function harness(scenario: CfMockScenario = {}, maxAttempts = 1) {
  const mock = createCodeforcesMock(scenario);
  const client = new CodeforcesClient({
    fetchImpl: mock.fetchImpl,
    // No real waiting: the live client spaces requests 2.1s apart.
    sleep: async () => undefined,
    minIntervalMs: 0,
  });

  const register = (): void => {
    clearRegistryForTesting();
    registerProvider(
      createCodeforcesProvider({
        handle: HANDLE,
        client,
        timeZone: "Asia/Kolkata",
        onLimitation: async (capability, limitation) => {
          await recordLimitation(prisma, "CODEFORCES", capability, limitation).catch(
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
    maxAttempts,
    env: { CODEFORCES_HANDLE: HANDLE },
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
    where: { provider: "CODEFORCES" },
    update: {
      enabled: true,
      externalUsername: HANDLE,
      lastSuccessfulSyncAt: null,
      consecutiveFailures: 0,
      backoffUntil: null,
    },
    create: {
      provider: "CODEFORCES",
      enabled: true,
      externalUsername: HANDLE,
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
  h.engine.run({ provider: "CODEFORCES", mode: "FULL_BACKFILL", trigger: "MANUAL" });

// ---------------------------------------------------------------------------
// Pure normalisation
// ---------------------------------------------------------------------------

describe("normalisation", () => {
  test("problem identity is contestId-index, since there is no global id", () => {
    expect(problemExternalId({ contestId: 2286, index: "H" })).toBe("2286-H");
  });

  test("a problem without a contest still gets a stable id", () => {
    // Gym/archive problems have no contestId; a bare index would collide.
    expect(problemExternalId({ index: "A" })).toBe("problemset-A");
  });

  test("verdicts map to the enum while keeping the raw string", () => {
    expect(mapVerdict("OK")).toEqual({ verdict: "ACCEPTED", isAccepted: true });
    expect(mapVerdict("WRONG_ANSWER").isAccepted).toBe(false);
    expect(mapVerdict("COMPILATION_ERROR").verdict).toBe("COMPILE_ERROR");
    expect(mapVerdict("IDLENESS_LIMIT_EXCEEDED").verdict).toBe("TIME_LIMIT_EXCEEDED");
    // Still judging is not a failure and definitely not an acceptance.
    expect(mapVerdict(undefined)).toEqual({ verdict: "PENDING", isAccepted: false });
    expect(mapVerdict("SKIPPED").verdict).toBe("OTHER");
  });

  test("an unrated user yields null ratings, never zero", () => {
    const record = normalizeProfile({ handle: "nobody" });
    expect(record.rating).toBeNull();
    expect(record.maxRating).toBeNull();
    expect(record.rank).toBeNull();
  });

  test("a submission whose problem has no rating yields null, not 0", () => {
    const submission = {
      id: 1,
      contestId: 1800,
      creationTimeSeconds: Math.floor(Date.UTC(2026, 10, 20, 12, 0, 0) / 1000),
      problem: { contestId: 1800, index: "A", name: "X", type: "PROGRAMMING", tags: ["dp"] },
      author: { members: [{ handle: HANDLE }] },
      programmingLanguage: "C++20 (GCC 13)",
      verdict: "OK",
    };
    // user.status USUALLY includes problem.rating (207/212 on a real
    // account), but omits it for genuinely unrated problems. Absent must
    // become null - never 0, which would assert a difficulty of zero.
    const record = normalizeSubmission(submission, "Asia/Kolkata");
    expect(record.problem.ratingValue).toBeNull();
    expect(record.problem.tags).toEqual(["dp"]);

    // And when it IS present, it is carried through.
    const rated = normalizeSubmission(
      { ...submission, problem: { ...submission.problem, rating: 1300 } },
      "Asia/Kolkata",
    );
    expect(rated.problem.ratingValue).toBe(1300);
  });

  test("submissions bucket into IST local dates", () => {
    const base = {
      id: 2,
      contestId: 1800,
      problem: { contestId: 1800, index: "A", name: "X", type: "PROGRAMMING", tags: [] },
      author: { members: [{ handle: HANDLE }] },
      programmingLanguage: "Python 3.8.10",
      verdict: "OK",
    };
    // 18:29:59Z is still the same IST day; 18:30:00Z is the next.
    const before = normalizeSubmission(
      { ...base, creationTimeSeconds: Math.floor(Date.UTC(2026, 10, 20, 18, 29, 59) / 1000) },
      "Asia/Kolkata",
    );
    const after = normalizeSubmission(
      { ...base, creationTimeSeconds: Math.floor(Date.UTC(2026, 10, 20, 18, 30, 0) / 1000) },
      "Asia/Kolkata",
    );
    expect(before.localDate).toBe("2026-11-20");
    expect(after.localDate).toBe("2026-11-21");
  });
});

// ---------------------------------------------------------------------------
// Sync
// ---------------------------------------------------------------------------

describe("synchronisation", () => {
  test("a full backfill stores profile, contests, submissions and problems", async () => {
    const result = await fullSync();
    expect(result.status).toBe("SUCCESS");
    expect(result.capabilities.map((c) => c.capability)).toEqual([
      "profile",
      "contests",
      "submissions",
      "problem_metadata",
    ]);

    const [submissions, problems, contests, participations] = await Promise.all([
      prisma.problemSubmission.count({ where: { provider: "CODEFORCES" } }),
      prisma.problem.count({ where: { provider: "CODEFORCES" } }),
      prisma.contest.count({ where: { provider: "CODEFORCES" } }),
      prisma.contestParticipation.count({ where: { provider: "CODEFORCES" } }),
    ]);
    expect(submissions).toBe(5);
    expect(problems).toBeGreaterThan(0);
    expect(contests).toBe(2);
    expect(participations).toBe(2);
  });

  test("re-running creates no duplicates", async () => {
    await fullSync();
    const before = {
      submissions: await prisma.problemSubmission.count({ where: { provider: "CODEFORCES" } }),
      problems: await prisma.problem.count({ where: { provider: "CODEFORCES" } }),
      contests: await prisma.contestParticipation.count({ where: { provider: "CODEFORCES" } }),
      events: await prisma.activityEvent.count({ where: { provider: "CODEFORCES" } }),
    };

    const again = await fullSync();
    const after = {
      submissions: await prisma.problemSubmission.count({ where: { provider: "CODEFORCES" } }),
      problems: await prisma.problem.count({ where: { provider: "CODEFORCES" } }),
      contests: await prisma.contestParticipation.count({ where: { provider: "CODEFORCES" } }),
      events: await prisma.activityEvent.count({ where: { provider: "CODEFORCES" } }),
    };

    expect(after).toEqual(before);
    // Second run reports skips, not creates.
    expect(again.capabilities.find((c) => c.capability === "submissions")?.created).toBe(0);
  });

  test("rating history is stored per contest, not just a current value", async () => {
    await fullSync();
    const rows = await prisma.contestParticipation.findMany({
      where: { provider: "CODEFORCES" },
      orderBy: { participatedAt: "asc" },
    });
    // The column is DECIMAL(10,3) now (shared with LeetCode's fractional
    // ratings); Codeforces' integers must survive the widening exactly.
    expect(rows.map((r) => Number(r.newRating))).toEqual([1456, 1572]);
    expect(rows.map((r) => Number(r.ratingChange))).toEqual([56, 116]);
  });

  test("a contest at 18:35Z lands on the next IST day", async () => {
    await fullSync();
    const rows = await prisma.contestParticipation.findMany({
      where: { provider: "CODEFORCES" },
      orderBy: { participatedAt: "asc" },
    });
    // 2026-11-20T18:35Z -> 2026-11-21 IST
    expect(rows[1]?.localDate.toISOString().slice(0, 10)).toBe("2026-11-21");
  });

  test("problem difficulty comes from problemset, not from submissions", async () => {
    await fullSync();
    const rated = await prisma.problem.count({
      where: { provider: "CODEFORCES", ratingValue: { not: null } },
    });
    // user.status carries no rating at all, so any non-null value proves the
    // enrichment pass ran.
    expect(rated).toBeGreaterThan(0);
  });

  test("tags are attached and deduplicated", async () => {
    await fullSync();
    const tags = await prisma.tag.count({ where: { provider: "CODEFORCES" } });
    expect(tags).toBeGreaterThan(0);

    await fullSync();
    expect(await prisma.tag.count({ where: { provider: "CODEFORCES" } })).toBe(tags);
  });

  test("only accepted submissions become activity events", async () => {
    await fullSync();
    const accepted = await prisma.problemSubmission.count({
      where: { provider: "CODEFORCES", isAccepted: true },
    });
    const solvedEvents = await prisma.activityEvent.count({
      where: { provider: "CODEFORCES", type: "problem_solved" },
    });
    // Rejected attempts are stored but are not achievements.
    expect(solvedEvents).toBe(accepted);
    expect(accepted).toBeLessThan(5);

    // Contests are a separate event type, so the total is larger.
    const contestEvents = await prisma.activityEvent.count({
      where: { provider: "CODEFORCES", type: "contest" },
    });
    expect(contestEvents).toBe(2);
  });

  test("submissions paginate until a short page arrives", async () => {
    const paged = harness({ submissionCount: 25 });
    const engine = paged.engine;
    await engine.run({
      provider: "CODEFORCES",
      mode: "FULL_BACKFILL",
      trigger: "MANUAL",
      capabilities: ["submissions"],
    });
    expect(await prisma.problemSubmission.count({ where: { provider: "CODEFORCES" } })).toBe(25);
  });

  test("an unknown handle fails terminally without retrying", async () => {
    const bad = harness(
      { failures: [{ method: "user.info", times: 99, comment: "handles: User with handle x not found" }] },
      3,
    );
    const result = await bad.engine.run({
      provider: "CODEFORCES",
      mode: "FULL_BACKFILL",
      trigger: "MANUAL",
      capabilities: ["profile"],
    });
    expect(result.status).toBe("FAILED");
    // NOT_FOUND is terminal: one attempt, no retry storm.
    expect(bad.mock.countCalls("user.info")).toBe(1);
  });

  test("a rate-limit comment is retried", async () => {
    const limited = harness(
      { failures: [{ method: "user.rating", times: 1, comment: "Call limit exceeded" }] },
      3,
    );
    const result = await limited.engine.run({
      provider: "CODEFORCES",
      mode: "FULL_BACKFILL",
      trigger: "MANUAL",
      capabilities: ["contests"],
    });
    expect(result.status).toBe("SUCCESS");
    expect(limited.mock.countCalls("user.rating")).toBe(2);
  });

  test("one failing capability leaves the others intact", async () => {
    const partial = harness(
      { failures: [{ method: "user.rating", times: 99, comment: "Call limit exceeded" }] },
      1,
    );
    const result = await partial.engine.run({
      provider: "CODEFORCES",
      mode: "FULL_BACKFILL",
      trigger: "MANUAL",
    });
    expect(result.status).toBe("PARTIAL_SUCCESS");
    expect(result.capabilities.filter((c) => !c.ok).map((c) => c.capability)).toEqual([
      "contests",
    ]);
    // Submissions still landed.
    expect(
      await prisma.problemSubmission.count({ where: { provider: "CODEFORCES" } }),
    ).toBeGreaterThan(0);
  });

  test("coverage is recorded per capability", async () => {
    await fullSync();
    const coverage = await prisma.providerCoverage.findMany({
      where: { provider: "CODEFORCES" },
    });
    expect(coverage.map((c) => c.capability).sort()).toEqual([
      "contests",
      "problem_metadata",
      "profile",
      "submissions",
    ]);
  });

  test("the problemset is NOT re-downloaded on a routine incremental sync", async () => {
    // problemset.problems is a single multi-megabyte response covering the
    // whole archive. Re-downloading it every routine sync is pure waste, so a
    // fresh cached copy short-circuits the capability.
    const start = shared.mock.countCalls("problemset.problems");
    await fullSync();
    const afterBackfill = shared.mock.countCalls("problemset.problems");
    expect(afterBackfill - start).toBe(1);

    await shared.engine.run({
      provider: "CODEFORCES",
      mode: "INCREMENTAL",
      trigger: "SCHEDULED",
    });
    // No additional call: the incremental run skipped it.
    expect(shared.mock.countCalls("problemset.problems") - afterBackfill).toBe(0);
  });

  test("a FULL_BACKFILL always refetches the problemset", async () => {
    // The documented way to force a refresh when ratings or tags have changed.
    const start = shared.mock.countCalls("problemset.problems");
    await fullSync();
    await fullSync();
    expect(shared.mock.countCalls("problemset.problems") - start).toBe(2);
  });

  test("an expired cache refetches on an incremental sync", async () => {
    await fullSync();
    // Age the cursor past the TTL.
    await prisma.providerCoverage.update({
      where: {
        provider_capability: { provider: "CODEFORCES", capability: "problem_metadata" },
      },
      data: { cursor: new Date(Date.now() - 30 * 86_400_000).toISOString() },
    });

    const before = shared.mock.countCalls("problemset.problems");
    await shared.engine.run({
      provider: "CODEFORCES",
      mode: "INCREMENTAL",
      trigger: "SCHEDULED",
    });
    expect(shared.mock.countCalls("problemset.problems")).toBe(before + 1);
  });

  test("problem metadata declares that ratings are current, not historical", async () => {
    await fullSync();
    const coverage = await prisma.providerCoverage.findUnique({
      where: {
        provider_capability: { provider: "CODEFORCES", capability: "problem_metadata" },
      },
    });
    const codes = (coverage?.limitations as Array<{ code: string }>).map((l) => l.code);
    expect(codes).toContain("PROVIDER_HISTORY_RESTRICTED");
  });
});

// ---------------------------------------------------------------------------
// API
// ---------------------------------------------------------------------------

describe("API endpoints", () => {
  const ENDPOINTS = [
    "/api/v1/codeforces/profile",
    "/api/v1/codeforces/stats",
    "/api/v1/codeforces/submissions",
    "/api/v1/codeforces/contests",
    "/api/v1/codeforces/rating-history",
    "/api/v1/codeforces/topics",
  ] as const;

  const runner = new SyncRunner({ prisma, engine: shared.engine, logger, schedulerEnabled: false });
  const { app } = createApp({ env, prisma, logger, syncRunner: runner });

  test("every endpoint rejects an anonymous caller", async () => {
    for (const path of ENDPOINTS) {
      expect((await app.request(path)).status).toBe(401);
    }
  });

  test("a key without read:codeforces gets 403", async () => {
    const narrow = await createTestKey(prisma, { scopes: ["read:github"], name: "cf-narrow" });
    for (const path of ENDPOINTS) {
      const response = await app.request(path, { headers: authHeaders(narrow.raw) });
      expect(response.status).toBe(403);
    }
  });

  test("serves synced data and separates solved from accepted", async () => {
    await fullSync();
    const key = await createTestKey(prisma, {
      scopes: ["read:codeforces", "read:system"],
      name: "cf-read",
    });

    const response = await app.request("/api/v1/codeforces/stats", {
      headers: authHeaders(key.raw),
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      data: {
        solvedUnique: number;
        acceptedSubmissions: number;
        totalSubmissions: number;
        acceptanceRate: number;
        rating: { current: number | null; max: number | null };
      };
      meta: { freshness: Record<string, { status: string }> };
    };

    expect(body.data.totalSubmissions).toBe(5);
    // Distinct problems solved <= accepted submissions, and both are reported.
    expect(body.data.solvedUnique).toBeLessThanOrEqual(body.data.acceptedSubmissions);
    expect(body.data.rating.current).toBe(1456);
    expect(body.data.rating.max).toBe(1572);
    expect(body.meta.freshness["codeforces"]).toBeDefined();
  });

  test("rating history is a series, with null extremes when unrated", async () => {
    await fullSync();
    const key = await createTestKey(prisma, { scopes: ["read:codeforces"], name: "cf-rh" });
    const response = await app.request("/api/v1/codeforces/rating-history", {
      headers: authHeaders(key.raw),
    });
    const body = (await response.json()) as {
      data: { points: Array<{ rating: number; change: number }>; current: number; max: number };
    };
    expect(body.data.points.length).toBe(2);
    expect(body.data.current).toBe(1572);
    expect(body.data.max).toBe(1572);
  });

  test("topics state that tag counts overlap", async () => {
    await fullSync();
    const key = await createTestKey(prisma, { scopes: ["read:codeforces"], name: "cf-topics" });
    const response = await app.request("/api/v1/codeforces/topics", {
      headers: authHeaders(key.raw),
    });
    const body = (await response.json()) as {
      data: { topics: Array<{ tag: string; solved: number }>; note: string };
    };
    expect(body.data.topics.length).toBeGreaterThan(0);
    // A problem has several tags, so the sum is not a partition - say so.
    expect(body.data.note).toContain("not a partition");
  });

  test("reads do not call Codeforces", async () => {
    await fullSync();
    const key = await createTestKey(prisma, { scopes: ["read:codeforces"], name: "cf-nocall" });
    const before = shared.mock.requests.length;
    for (const path of ENDPOINTS) {
      await app.request(path, { headers: authHeaders(key.raw) });
    }
    expect(shared.mock.requests.length).toBe(before);
  });
});
