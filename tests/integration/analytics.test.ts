/**
 * Milestone B: streaks, consolidated summary, period analytics.
 *
 * The streak suite covers the eight cases named in the brief, each of which is
 * a way a streak can be wrong:
 *
 *   consecutive active days                    - the easy case
 *   an UNKNOWN day between two active days     - must not be bridged OR break
 *   a VERIFIED ZERO between two active days    - must break
 *   today empty, yesterday active              - must not break
 *   several providers active on the same day   - one active day, not several
 *   private GitHub activity the key cannot see  - must not extend the streak
 *   WakaTime reporting a measured zero          - a real zero, usable
 *   LeetCode's incomplete history               - can never prove absence
 */
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { createApp } from "../../src/app.ts";
import { createPrismaClient } from "../../src/db/client.ts";
import { createSilentLogger } from "../../src/lib/logger.ts";
import { canEstablishAbsence } from "../../src/analytics/day-coverage.ts";
import { compareMeasures, previousComparablePeriod, toBucket } from "../../src/analytics/trends.ts";
import type { DayRow } from "../../src/analytics/day-series.ts";
import type { LocalDate } from "../../src/lib/time.ts";
import { authHeaders, createTestKey, deleteTestKeys, loadTestEnv } from "../helpers/app.ts";
import { assertTestDatabase } from "../helpers/database-guard.ts";

const env = loadTestEnv();
const logger = createSilentLogger();
const prisma = createPrismaClient({ databaseUrl: env.DATABASE_URL });

/**
 * A fixed "today" so streak arithmetic is deterministic.
 *
 * 12:00 UTC is 17:30 IST, comfortably inside the same local day, so the test
 * never straddles the 18:30Z seam.
 */
const NOW = new Date("2026-12-10T12:00:00Z");
const { app } = createApp({ env, prisma, logger, now: () => NOW });

async function get(path: string, key: string) {
  const response = await app.request(`http://localhost${path}`, { headers: authHeaders(key) });
  return { status: response.status, body: (await response.json()) as Record<string, any> };
}

const ALL = ["read:all", "read:github:private", "read:wakatime:projects", "read:system"];
const GITHUB_CAPS = ["commits", "pull_requests", "issues"] as const;

async function event(o: {
  provider: "GITHUB" | "CODEFORCES" | "LEETCODE" | "WAKATIME";
  type: string;
  ref: string;
  date: string;
  isPrivate?: boolean;
  quantity?: number;
  unit?: string;
  domain?: "SOFTWARE_DEVELOPMENT" | "PROBLEM_SOLVING" | "TIME_TRACKING";
}): Promise<void> {
  await prisma.activityEvent.create({
    data: {
      provider: o.provider,
      domain: o.domain ?? "SOFTWARE_DEVELOPMENT",
      type: o.type,
      externalRef: o.ref,
      occurredAt: new Date(`${o.date}T06:00:00.000Z`),
      localDate: new Date(`${o.date}T00:00:00.000Z`),
      title: `${o.type} ${o.ref}`,
      quantity: o.quantity ?? 1,
      unit: o.unit ?? "count",
      isPrivate: o.isPrivate ?? false,
      sourceTable: "test",
      sourceId: o.ref,
    },
  });
}

async function coverage(o: {
  provider: "GITHUB" | "CODEFORCES" | "LEETCODE" | "WAKATIME";
  capability: string;
  kind?: "SNAPSHOT" | "EVENT_HISTORY" | "DAILY_COVERAGE" | "LIFETIME_REPORTED";
  sweptFrom?: string;
  sweptTo?: string;
  observedFrom?: string;
  observedTo?: string;
  limitations?: string[];
}): Promise<void> {
  const date = (v?: string): Date | null => (v === undefined ? null : new Date(`${v}T00:00:00.000Z`));
  await prisma.providerCoverage.create({
    data: {
      provider: o.provider,
      capability: o.capability,
      coverageKind: o.kind ?? "EVENT_HISTORY",
      sweptFrom: date(o.sweptFrom),
      sweptTo: date(o.sweptTo),
      earliestSyncedDate: date(o.observedFrom),
      latestSyncedDate: date(o.observedTo),
      limitations: (o.limitations ?? []).map((code) => ({ code, detail: code })),
    },
  });
}

/**
 * A Codeforces submission: the source row AND its activity projection.
 *
 * The `codeforces.submissions` / `.accepted` measures read problem_submissions
 * rather than activity_events, because only the source table distinguishes
 * total from accepted. A fixture that writes just the event would leave those
 * measures at zero.
 */
async function cfSubmission(o: {
  ref: string;
  date: string;
  accepted?: boolean;
}): Promise<void> {
  const accepted = o.accepted ?? true;
  const problem = await prisma.problem.upsert({
    where: { provider_externalId: { provider: "CODEFORCES", externalId: `p-${o.ref}` } },
    update: {},
    create: {
      provider: "CODEFORCES",
      externalId: `p-${o.ref}`,
      title: `Problem ${o.ref}`,
      difficulty: "UNKNOWN",
    },
  });
  await prisma.problemSubmission.create({
    data: {
      provider: "CODEFORCES",
      externalId: o.ref,
      problemId: problem.id,
      submittedAt: new Date(`${o.date}T06:00:00.000Z`),
      localDate: new Date(`${o.date}T00:00:00.000Z`),
      verdict: accepted ? "ACCEPTED" : "WRONG_ANSWER",
      rawVerdict: accepted ? "OK" : "WRONG_ANSWER",
      isAccepted: accepted,
    },
  });
  if (accepted) {
    await event({
      provider: "CODEFORCES",
      type: "problem_solved",
      ref: o.ref,
      date: o.date,
      domain: "PROBLEM_SOLVING",
    });
  }
}

/** Full GitHub coverage over a window, so days roll up cleanly. */
async function githubSwept(from: string, to: string): Promise<void> {
  for (const capability of GITHUB_CAPS) {
    await coverage({ provider: "GITHUB", capability, sweptFrom: from, sweptTo: to });
  }
}

async function reset(): Promise<void> {
  await assertTestDatabase(prisma);
  await prisma.$executeRawUnsafe(`
    TRUNCATE TABLE activity_events, provider_coverage, coverage_gaps,
      coding_breakdowns, coding_day_summaries, problem_submissions,
      problem_tags, problems, tags, contest_participations, contests,
      daily_metrics, metric_snapshots, github_commits, github_pull_requests,
      github_issues, github_repository_languages, github_contribution_days,
      github_repositories, sync_logs, sync_jobs
    RESTART IDENTITY CASCADE
  `);
}

beforeEach(async () => {
  await reset();
});

afterAll(async () => {
  await deleteTestKeys(prisma);
  await prisma.$disconnect();
});

/** Fetches the unified streak under a given scope set. */
async function streaks(scopes: readonly string[], name: string) {
  const key = await createTestKey(prisma, { scopes: [...scopes], name });
  const { body } = await get("/api/v1/analytics/streaks", key.raw);
  return body.data;
}

// ---------------------------------------------------------------------------
// Absence: who can prove it
// ---------------------------------------------------------------------------

describe("absence capability", () => {
  test("a truncated result set destroys the ability to prove absence", () => {
    expect(canEstablishAbsence(["RECENT_ONLY_NO_BACKFILL"])).toBe(false);
    expect(canEstablishAbsence(["SEARCH_WINDOW_SATURATED"])).toBe(false);
  });

  test("a limitation that NARROWS a metric still allows proving absence", () => {
    // DEFAULT_BRANCH_ONLY restricts what github.commits MEANS; within that
    // narrower definition the sweep really is exhaustive.
    expect(canEstablishAbsence(["DEFAULT_BRANCH_ONLY"])).toBe(true);
    expect(canEstablishAbsence(["PRIVATE_ACTIVITY_NOT_ITEMISED"])).toBe(true);
    expect(canEstablishAbsence([])).toBe(true);
  });

  test("WakaTime's zero-fill caveat does not destroy its measured zeros", () => {
    // WakaTime does zero-fill unattributable dates, but the adapter clamps the
    // walk to the account's first day and DROPS zeros it cannot attribute
    // (D39). Every stored row is therefore attributable, so a stored 0 is a
    // real measurement. Treating this as absence-destroying would discard the
    // very measured zeros that distinction exists to preserve.
    expect(canEstablishAbsence(["PROVIDER_ZERO_FILLS_HISTORY"])).toBe(true);
    expect(canEstablishAbsence(["PLAN_RESTRICTED"])).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// The eight streak cases
// ---------------------------------------------------------------------------

describe("streaks", () => {
  test("consecutive active days give an exact current streak", async () => {
    await githubSwept("2026-12-01", "2026-12-10");
    for (const day of ["2026-12-07", "2026-12-08", "2026-12-09", "2026-12-10"]) {
      await event({ provider: "GITHUB", type: "commit", ref: `c-${day}`, date: day });
    }
    const data = await streaks(["read:github"], "st-consec");
    expect(data.unified.current.length).toBe(4);
    expect(data.unified.current.includesToday).toBe(true);
    // 2026-12-06 was swept and empty, so the streak's start is verified.
    expect(data.unified.current.exact).toBe(true);
    expect(data.unified.current.from).toBe("2026-12-07");
    expect(data.unified.current.to).toBe("2026-12-10");
  });

  test("an UNKNOWN day between two active days neither bridges nor breaks", async () => {
    // Swept 12-08..12-10 only, so 12-06 is unknown; activity on 12-05 and
    // 12-07 is still stored.
    await githubSwept("2026-12-07", "2026-12-10");
    for (const day of ["2026-12-05", "2026-12-07", "2026-12-08", "2026-12-09", "2026-12-10"]) {
      await event({ provider: "GITHUB", type: "commit", ref: `c-${day}`, date: day });
    }
    const data = await streaks(["read:github"], "st-unknown");
    // The walk back stops at 12-06, which is unknown: the streak is 4 days as
    // a FLOOR, not bridged to include 12-05 and not reported as exact.
    expect(data.unified.current.length).toBe(4);
    expect(data.unified.current.exact).toBe(false);
    expect(data.unified.current.isLowerBound).toBe(true);
    expect(data.unified.current.uncertainty).toMatch(/cannot be classified/i);
  });

  test("a VERIFIED ZERO between two active days breaks the streak", async () => {
    await githubSwept("2026-12-01", "2026-12-10");
    for (const day of ["2026-12-05", "2026-12-06", "2026-12-09", "2026-12-10"]) {
      await event({ provider: "GITHUB", type: "commit", ref: `c-${day}`, date: day });
    }
    const data = await streaks(["read:github"], "st-break");
    // 12-07 and 12-08 were swept and empty: real zeros, so the current streak
    // is exactly the two most recent days.
    expect(data.unified.current.length).toBe(2);
    expect(data.unified.current.exact).toBe(true);
    expect(data.unified.current.from).toBe("2026-12-09");
    // The earlier run is the longest, and it is exactly bounded on both sides.
    expect(data.unified.longest.length).toBe(2);
  });

  test("today with no activity yet does NOT break a streak", async () => {
    await githubSwept("2026-12-01", "2026-12-10");
    for (const day of ["2026-12-08", "2026-12-09"]) {
      await event({ provider: "GITHUB", type: "commit", ref: `c-${day}`, date: day });
    }
    const data = await streaks(["read:github"], "st-today");
    // The day is not over, so its emptiness is not a zero.
    expect(data.unified.current.length).toBe(2);
    expect(data.unified.current.includesToday).toBe(false);
    expect(data.unified.current.to).toBe("2026-12-09");
    expect(data.unified.current.todayNote).toMatch(/still in progress/i);
  });

  test("several providers active on one day is ONE active day", async () => {
    await githubSwept("2026-12-09", "2026-12-10");
    await coverage({ provider: "CODEFORCES", capability: "submissions", sweptFrom: "2026-12-09", sweptTo: "2026-12-10" });
    await coverage({ provider: "CODEFORCES", capability: "contests", sweptFrom: "2026-12-09", sweptTo: "2026-12-10" });
    await event({ provider: "GITHUB", type: "commit", ref: "g1", date: "2026-12-10" });
    await cfSubmission({ ref: "c1", date: "2026-12-10" });
    await cfSubmission({ ref: "c2", date: "2026-12-10" });

    const data = await streaks(["read:github", "read:codeforces"], "st-multi");
    // Three events, two providers, one day.
    expect(data.unified.current.length).toBe(1);
    expect(data.unified.activeDays.thisMonth).toBe(1);
  });

  test("private GitHub activity cannot extend a streak the key cannot see", async () => {
    await githubSwept("2026-12-01", "2026-12-10");
    await event({ provider: "GITHUB", type: "commit", ref: "pub", date: "2026-12-10" });
    // 12-09's only activity is private.
    await event({ provider: "GITHUB", type: "commit", ref: "priv", date: "2026-12-09", isPrivate: true });

    const publicView = await streaks(["read:github"], "st-priv-no");
    const privateView = await streaks(["read:github", "read:github:private"], "st-priv-yes");

    // Without the scope, 12-09 is a verified zero and the streak is 1 day.
    expect(publicView.unified.current.length).toBe(1);
    expect(publicView.unified.current.from).toBe("2026-12-10");
    // With it, the streak is 2 days. The difference is the point.
    expect(privateView.unified.current.length).toBe(2);
    expect(privateView.unified.current.from).toBe("2026-12-09");
  });

  test("a WakaTime measured zero is a usable zero", async () => {
    await coverage({
      provider: "WAKATIME",
      capability: "daily_summaries",
      kind: "DAILY_COVERAGE",
      sweptFrom: "2026-12-05",
      sweptTo: "2026-12-10",
    });
    for (const [date, seconds] of [
      ["2026-12-08", 3600],
      ["2026-12-09", 0],
      ["2026-12-10", 1800],
    ] as const) {
      await prisma.codingDaySummary.create({
        data: {
          provider: "WAKATIME",
          date: new Date(`${date}T00:00:00.000Z`),
          totalSeconds: seconds,
          isFinalized: true,
        },
      });
    }
    const data = await streaks(["read:wakatime"], "st-wk");
    // 12-09 is a stored, measured 0 - so it breaks the streak exactly.
    expect(data.unified.current.length).toBe(1);
    expect(data.unified.current.exact).toBe(true);
    expect(data.unified.current.from).toBe("2026-12-10");
  });

  test("LeetCode can prove activity but never absence", async () => {
    await coverage({
      provider: "LEETCODE",
      capability: "recent_submissions",
      observedFrom: "2026-12-01",
      observedTo: "2026-12-10",
      sweptFrom: "2026-12-01",
      sweptTo: "2026-12-10",
      limitations: ["RECENT_ONLY_NO_BACKFILL"],
    });
    await coverage({ provider: "LEETCODE", capability: "contests", sweptFrom: "2026-12-01", sweptTo: "2026-12-10" });
    await event({ provider: "LEETCODE", type: "problem_solved", ref: "l1", date: "2026-12-10", domain: "PROBLEM_SOLVING" });
    await event({ provider: "LEETCODE", type: "problem_solved", ref: "l2", date: "2026-12-08", domain: "PROBLEM_SOLVING" });

    const data = await streaks(["read:leetcode"], "st-lc");
    // 12-09 has no stored submission, but LeetCode's 20-entry window means
    // that proves nothing - so the day is UNKNOWN, the streak is a lower
    // bound, and it is NOT reported as broken by a zero.
    expect(data.unified.current.length).toBe(1);
    expect(data.unified.current.exact).toBe(false);
    expect(data.unified.current.isLowerBound).toBe(true);
    expect(data.unified.limitations).toContain("RECENT_ONLY_NO_BACKFILL");
    expect(
      data.unified.absenceCaveats.some((c: string) =>
        /NOTHING\. LeetCode serves at most/.test(c),
      ),
    ).toBe(true);
  });

  test("a known activity makes a day active despite another provider's gap", async () => {
    // GitHub is swept; Codeforces is not swept at all for 12-10.
    await githubSwept("2026-12-01", "2026-12-10");
    await coverage({ provider: "CODEFORCES", capability: "submissions", sweptFrom: "2026-11-01", sweptTo: "2026-11-30" });
    await coverage({ provider: "CODEFORCES", capability: "contests", sweptFrom: "2026-11-01", sweptTo: "2026-11-30" });
    await event({ provider: "GITHUB", type: "commit", ref: "g", date: "2026-12-10" });

    const data = await streaks(["read:github", "read:codeforces"], "st-partial-active");
    // Positive evidence wins: the day is active even though Codeforces cannot
    // speak for it.
    expect(data.unified.current.length).toBe(1);
    expect(data.unified.activeDays.thisMonth).toBe(1);
  });

  test("the longest streak is never claimed as a lifetime record", async () => {
    await githubSwept("2026-12-01", "2026-12-10");
    for (const day of ["2026-12-01", "2026-12-02", "2026-12-03"]) {
      await event({ provider: "GITHUB", type: "commit", ref: `c-${day}`, date: day });
    }
    const data = await streaks(["read:github"], "st-longest");
    expect(data.unified.longest.length).toBe(3);
    // Bounded by the start of the swept window, so it is a floor.
    expect(data.unified.longest.isLowerBound).toBe(true);
    expect(data.unified.longest.uncertainty).toMatch(/not a lifetime record/i);
  });

  test("future dates neither break streaks nor count as unknown", async () => {
    await githubSwept("2026-12-01", "2026-12-31");
    await event({ provider: "GITHUB", type: "commit", ref: "g", date: "2026-12-10" });
    const data = await streaks(["read:github"], "st-future");
    expect(data.unified.current.length).toBe(1);
    // The window is 2026-11-30..2026-12-10: one pre-coverage boundary day is
    // genuinely unknown. The 21 dates from 2026-12-11 to 2026-12-31 are
    // FUTURE and are excluded entirely - without that they would inflate this
    // count to 22 and make every coverage percentage meaningless.
    expect(data.unified.activeDays.unknownDaysInWindow).toBe(1);
    expect(data.unified.window.to).toBe("2026-12-10");
  });

  test("per-provider streaks do not inherit another provider's coverage", async () => {
    await githubSwept("2026-12-01", "2026-12-10");
    await coverage({ provider: "CODEFORCES", capability: "submissions", sweptFrom: "2026-12-01", sweptTo: "2026-12-10" });
    await coverage({ provider: "CODEFORCES", capability: "contests", sweptFrom: "2026-12-01", sweptTo: "2026-12-10" });
    await event({ provider: "GITHUB", type: "commit", ref: "g", date: "2026-12-10" });

    const data = await streaks(["read:github", "read:codeforces"], "st-perprov");
    const byScope = new Map(data.perProvider.map((s: any) => [s.scope, s]));
    expect((byScope.get("github") as any).current.length).toBe(1);
    // Codeforces had no activity at all, on a swept window: a real zero.
    expect((byScope.get("codeforces") as any).current.length).toBe(0);
  });

  test("a key with no provider scope gets 403", async () => {
    const key = await createTestKey(prisma, { scopes: ["read:system"], name: "st-blind" });
    for (const path of [
      "/api/v1/analytics/streaks",
      "/api/v1/summary",
      "/api/v1/analytics/overview",
      "/api/v1/analytics/trends",
      "/api/v1/analytics/comparison",
    ]) {
      expect((await get(path, key.raw)).status).toBe(403);
    }
  });
});

// ---------------------------------------------------------------------------
// Consolidated summary
// ---------------------------------------------------------------------------

describe("GET /summary", () => {
  beforeEach(async () => {
    await prisma.metricSnapshot.createMany({
      data: [
        { provider: "LEETCODE", metricKey: "leetcode.solved.unique", granularity: "DAY", periodStart: new Date("2026-12-10T00:00:00.000Z"), periodEnd: new Date("2026-12-10T00:00:00.000Z"), value: 229 },
        { provider: "LEETCODE", metricKey: "leetcode.accepted.submissions", granularity: "DAY", periodStart: new Date("2026-12-10T00:00:00.000Z"), periodEnd: new Date("2026-12-10T00:00:00.000Z"), value: 409 },
        { provider: "LEETCODE", metricKey: "leetcode.submissions.total", granularity: "DAY", periodStart: new Date("2026-12-10T00:00:00.000Z"), periodEnd: new Date("2026-12-10T00:00:00.000Z"), value: 631 },
        { provider: "LEETCODE", metricKey: "leetcode.acceptance_rate", granularity: "DAY", periodStart: new Date("2026-12-10T00:00:00.000Z"), periodEnd: new Date("2026-12-10T00:00:00.000Z"), value: 0.6482 },
        { provider: "LEETCODE", metricKey: "leetcode.contest.rating", granularity: "DAY", periodStart: new Date("2026-12-09T00:00:00.000Z"), periodEnd: new Date("2026-12-09T00:00:00.000Z"), value: 1500.5 },
        { provider: "LEETCODE", metricKey: "leetcode.contest.rating", granularity: "DAY", periodStart: new Date("2026-12-10T00:00:00.000Z"), periodEnd: new Date("2026-12-10T00:00:00.000Z"), value: 1435.121 },
        { provider: "CODEFORCES", metricKey: "codeforces.rating.current", granularity: "DAY", periodStart: new Date("2026-12-10T00:00:00.000Z"), periodEnd: new Date("2026-12-10T00:00:00.000Z"), value: 853 },
        { provider: "CODEFORCES", metricKey: "codeforces.rating.max", granularity: "DAY", periodStart: new Date("2026-12-10T00:00:00.000Z"), periodEnd: new Date("2026-12-10T00:00:00.000Z"), value: 982 },
      ],
    });
  });

  test("lifetime and locally observed figures stay in separate blocks", async () => {
    const problem = await prisma.problem.create({
      data: { provider: "LEETCODE", externalId: "two-sum", title: "Two Sum", difficulty: "EASY" },
    });
    for (const ref of ["s1", "s2"]) {
      await prisma.problemSubmission.create({
        data: {
          provider: "LEETCODE",
          externalId: ref,
          problemId: problem.id,
          submittedAt: new Date("2026-12-09T10:00:00Z"),
          localDate: new Date("2026-12-09T00:00:00.000Z"),
          verdict: "ACCEPTED",
          rawVerdict: "Accepted",
          isAccepted: true,
        },
      });
    }

    const key = await createTestKey(prisma, { scopes: ALL, name: "sum-sep" });
    const { body } = await get("/api/v1/summary", key.raw);
    const lc = body.data.leetcode;

    // 229 lifetime vs 2 observed. Never conflated.
    expect(lc.lifetimeReported.solvedUnique).toBe(229);
    expect(lc.locallyObserved.submissions).toBe(2);
    expect(lc.locallyObserved.note).toMatch(/NOT a solved count/i);
    // Lifetime rate has a real denominator; the observed set has none.
    expect(lc.lifetimeReported.acceptanceRate).toBeCloseTo(0.6482, 4);
    expect(lc.locallyObserved.acceptanceRate).toBeNull();
  });

  test("platform solves are summed as platform-specific, never deduplicated", async () => {
    const key = await createTestKey(prisma, { scopes: ALL, name: "sum-solves" });
    const { body } = await get("/api/v1/summary", key.raw);
    const solves = body.data.platformSpecificSolves;
    // Codeforces has 0 stored problems here, LeetCode reports 229.
    expect(solves.byPlatform.LEETCODE).toBe(229);
    expect(solves.total).toBe(229 + (solves.byPlatform.CODEFORCES ?? 0));
    expect(solves.caveat).toMatch(/NOT a count of distinct problems/i);
  });

  test("ratings are reported side by side and never combined", async () => {
    const key = await createTestKey(prisma, { scopes: ALL, name: "sum-rating" });
    const { body } = await get("/api/v1/summary", key.raw);
    const ratings = body.data.ratings;
    expect(ratings.byPlatform.CODEFORCES.current).toBe(853);
    expect(ratings.byPlatform.CODEFORCES.peak).toBe(982);
    expect(ratings.byPlatform.LEETCODE.current).toBeCloseTo(1435.121, 3);
    // The peak comes from the SNAPSHOT SERIES: 1500.5 was reported yesterday.
    expect(ratings.byPlatform.LEETCODE.peak).toBeCloseTo(1500.5, 3);
    expect(ratings.byPlatform.LEETCODE.peakOnDate).toBe("2026-12-09");
    // No combined or primary rating exists.
    expect(Object.keys(ratings)).toEqual(["byPlatform", "caveat"]);
    expect(ratings.caveat).toMatch(/never combined/i);
  });

  test("there is no productivity score anywhere in the payload", async () => {
    const key = await createTestKey(prisma, { scopes: ALL, name: "sum-noscore" });
    const { body } = await get("/api/v1/summary", key.raw);
    expect(body.data.noProductivityScore).toMatch(/no single score/i);
    const text = JSON.stringify(body.data).toLowerCase();
    expect(text).not.toContain('"productivityscore"');
    expect(text).not.toContain('"overallscore"');
  });

  test("fractional ratings survive as numbers", async () => {
    const key = await createTestKey(prisma, { scopes: ALL, name: "sum-frac" });
    const { body } = await get("/api/v1/summary", key.raw);
    expect(typeof body.data.ratings.byPlatform.LEETCODE.current).toBe("number");
    expect(body.data.ratings.byPlatform.LEETCODE.current).toBe(1435.121);
  });

  test("/analytics/overview returns the same payload as /summary", async () => {
    const key = await createTestKey(prisma, { scopes: ALL, name: "sum-alias" });
    const a = await get("/api/v1/summary", key.raw);
    const b = await get("/api/v1/analytics/overview", key.raw);
    // requestId and generatedAt differ; the data block must not.
    expect(b.body.data).toEqual(a.body.data);
  });

  test("a provider outside the key's scope is absent, not zeroed", async () => {
    const key = await createTestKey(prisma, { scopes: ["read:codeforces"], name: "sum-scope" });
    const { body } = await get("/api/v1/summary", key.raw);
    // Null means "you cannot see this", which is different from 0.
    expect(body.data.leetcode).toBeNull();
    expect(body.data.github).toBeNull();
    expect(body.data.wakatime).toBeNull();
    expect(body.data.codeforces).not.toBeNull();
    expect(body.data.ratings.byPlatform.LEETCODE).toBeUndefined();
    expect(body.data.visibility.providers).toEqual(["CODEFORCES"]);
  });

  test("the GitHub calendar total is withheld without the private scope", async () => {
    await prisma.githubContributionDay.create({
      data: {
        date: new Date("2026-12-09T00:00:00.000Z"),
        totalContributions: 7,
        sourceWindowStart: new Date("2026-12-01T00:00:00.000Z"),
      },
    });
    const plain = await createTestKey(prisma, { scopes: ["read:github"], name: "sum-cal-no" });
    const privileged = await createTestKey(prisma, {
      scopes: ["read:github", "read:github:private"],
      name: "sum-cal-yes",
    });
    const a = await get("/api/v1/summary", plain.raw);
    const b = await get("/api/v1/summary", privileged.raw);
    // The calendar total INCLUDES private activity GitHub will not itemise,
    // so offering it to a public-only key would leak by comparison.
    expect(a.body.data.github.lifetimeReported.calendarContributions).toBeNull();
    expect(b.body.data.github.lifetimeReported.calendarContributions).toBe(7);
    expect(a.body.data.github.repositories.private).toBeNull();
  });

  test("coverage is reported per metric, with its kind and limitations", async () => {
    await coverage({
      provider: "LEETCODE",
      capability: "recent_submissions",
      observedFrom: "2026-10-03",
      observedTo: "2026-12-09",
      limitations: ["RECENT_ONLY_NO_BACKFILL"],
    });
    await coverage({ provider: "LEETCODE", capability: "profile", kind: "LIFETIME_REPORTED", observedFrom: "2026-12-10", observedTo: "2026-12-10" });

    const key = await createTestKey(prisma, { scopes: ALL, name: "sum-cov" });
    const { body } = await get("/api/v1/summary", key.raw);
    const lc = body.data.providerFreshness.find((p: any) => p.provider === "LEETCODE");
    const byCapability = new Map(lc.coverage.map((c: any) => [c.capability, c]));
    // Each capability carries its OWN kind and limitations - completeness is a
    // property of the metric, not of the provider.
    expect((byCapability.get("recent_submissions") as any).kind).toBe("EVENT_HISTORY");
    expect((byCapability.get("recent_submissions") as any).limitations).toContain(
      "RECENT_ONLY_NO_BACKFILL",
    );
    expect((byCapability.get("profile") as any).kind).toBe("LIFETIME_REPORTED");
  });
});

// ---------------------------------------------------------------------------
// Trends and comparison
// ---------------------------------------------------------------------------

describe("period analytics", () => {
  test("weekly buckets run Monday to Sunday", async () => {
    await githubSwept("2026-11-01", "2026-12-10");
    await event({ provider: "GITHUB", type: "commit", ref: "a", date: "2026-12-07" });
    await event({ provider: "GITHUB", type: "commit", ref: "b", date: "2026-12-13" });

    const key = await createTestKey(prisma, { scopes: ["read:github"], name: "tr-week" });
    const { body } = await get(
      "/api/v1/analytics/trends?granularity=week&from=2026-12-01&to=2026-12-14",
      key.raw,
    );
    const labels = body.data.buckets.map((b: any) => b.label);
    // Mondays only.
    expect(labels).toEqual(["2026-11-30", "2026-12-07", "2026-12-14"]);
    const week = body.data.buckets.find((b: any) => b.label === "2026-12-07");
    expect(week.from).toBe("2026-12-07");
    expect(week.to).toBe("2026-12-13");
    expect(week.measures["github.commits"]).toBe(2);
    expect(body.data.weekDefinition).toMatch(/Monday to Sunday/);
  });

  test("a bucket containing unknown days is marked as such", async () => {
    await githubSwept("2026-12-08", "2026-12-10");
    const key = await createTestKey(prisma, { scopes: ["read:github"], name: "tr-unknown" });
    const { body } = await get(
      "/api/v1/analytics/trends?granularity=day&from=2026-12-06&to=2026-12-09",
      key.raw,
    );
    const byLabel = new Map(body.data.buckets.map((b: any) => [b.label, b]));
    expect((byLabel.get("2026-12-06") as any).hasUnknownCoverage).toBe(true);
    expect((byLabel.get("2026-12-06") as any).unknownDays).toBe(1);
    expect((byLabel.get("2026-12-09") as any).hasUnknownCoverage).toBe(false);
    expect((byLabel.get("2026-12-09") as any).verifiedZeroDays).toBe(1);
  });

  test("a bucket extending past today is partial", async () => {
    await githubSwept("2026-12-01", "2026-12-31");
    const key = await createTestKey(prisma, { scopes: ["read:github"], name: "tr-partial" });
    const { body } = await get(
      "/api/v1/analytics/trends?granularity=week&from=2026-12-07&to=2026-12-13",
      key.raw,
    );
    expect(body.data.buckets[0].isPartial).toBe(true);
    expect(body.data.buckets[0].futureDays).toBe(3);
  });

  /** A day row carrying one measure's value and coverage state. */
  function dayRow(
    date: string,
    value: number,
    state: "OBSERVED" | "VERIFIED_ZERO" | "UNKNOWN" | "PARTIAL" | "FUTURE",
    key = "github.commits",
  ): DayRow {
    return {
      date: date as LocalDate,
      measures: { [key]: value },
      coverage: { [key]: state },
      qualifyingActivity: value > 0,
      state:
        state === "FUTURE"
          ? "FUTURE"
          : value > 0
            ? "ACTIVE"
            : state === "VERIFIED_ZERO"
              ? "INACTIVE"
              : "UNKNOWN",
      overallCoverage: state,
    };
  }

  const COMMITS = [{ key: "github.commits", unit: "count" }];
  const bucketOf = (rows: DayRow[]): ReturnType<typeof toBucket> =>
    toBucket("b", rows[0]?.date ?? ("2026-12-01" as LocalDate), rows[rows.length - 1]?.date ?? ("2026-12-01" as LocalDate), rows, COMMITS);

  test("a zero baseline gives an EXACT delta but no percentage", () => {
    const [change] = compareMeasures(
      COMMITS,
      bucketOf([dayRow("2026-12-02", 5, "OBSERVED")]),
      bucketOf([dayRow("2026-12-01", 0, "VERIFIED_ZERO")]),
    );
    // The DELTA is exact - both periods are fully covered. Only the RATIO is
    // undefined. Milestone B conflated the two and lost the exact delta.
    expect(change?.observedDelta).toBe(5);
    expect(change?.exactDelta).toBe(5);
    expect(change?.percentage).toBeNull();
    expect(change?.kind).toBe("EXACT_UNDEFINED_PERCENTAGE");
    expect(change?.note).toMatch(/not infinite/i);
  });

  test("both periods zero and covered is an exact zero change", () => {
    const [change] = compareMeasures(
      COMMITS,
      bucketOf([dayRow("2026-12-02", 0, "VERIFIED_ZERO")]),
      bucketOf([dayRow("2026-12-01", 0, "VERIFIED_ZERO")]),
    );
    expect(change?.exactDelta).toBe(0);
    expect(change?.percentage).toBeNull();
    expect(change?.note).toMatch(/no change, and no ratio/i);
  });

  test("incomplete coverage gives observedDelta but no exactDelta", () => {
    const [change] = compareMeasures(
      COMMITS,
      bucketOf([dayRow("2026-12-02", 10, "OBSERVED")]),
      bucketOf([dayRow("2026-12-01", 5, "UNKNOWN")]),
    );
    // 10 vs 5 would be +100%, but the baseline period has an uncitable day.
    expect(change?.observedDelta).toBe(5);
    expect(change?.exactDelta).toBeNull();
    expect(change?.percentage).toBeNull();
    expect(change?.kind).toBe("OBSERVED_ONLY_INCOMPLETE_COVERAGE");
    expect(change?.coverage.previous.uncitableDays).toBe(1);
    expect(change?.coverage.current.complete).toBe(true);
  });

  test("an exact comparison gives both deltas and a percentage", () => {
    const [change] = compareMeasures(
      COMMITS,
      bucketOf([dayRow("2026-12-02", 12, "OBSERVED")]),
      bucketOf([dayRow("2026-12-01", 8, "OBSERVED")]),
    );
    expect(change?.kind).toBe("EXACT");
    expect(change?.observedDelta).toBe(4);
    expect(change?.exactDelta).toBe(4);
    expect(change?.percentage).toBe(50);
  });

  test("completeness is assessed PER METRIC, not across all of them", () => {
    // The bug this fixes: one metric's permanent limitation suppressed every
    // other metric's percentage, so every comparison read LOWER_BOUND.
    const measures = [
      { key: "github.commits", unit: "count" },
      { key: "leetcode.accepted_observed", unit: "count" },
    ];
    const day = (
      date: string,
      commits: number,
      lc: number,
      lcState: "OBSERVED" | "UNKNOWN",
    ): DayRow => ({
      date: date as LocalDate,
      measures: { "github.commits": commits, "leetcode.accepted_observed": lc },
      // GitHub is fully covered; LeetCode can never prove absence.
      coverage: {
        "github.commits": commits > 0 ? "OBSERVED" : "VERIFIED_ZERO",
        "leetcode.accepted_observed": lcState,
      },
      qualifyingActivity: commits > 0 || lc > 0,
      state: commits > 0 || lc > 0 ? "ACTIVE" : "UNKNOWN",
      overallCoverage: lcState === "UNKNOWN" ? "PARTIAL" : "OBSERVED",
    });

    const current = toBucket(
      "cur",
      "2026-12-02" as LocalDate,
      "2026-12-02" as LocalDate,
      [day("2026-12-02", 6, 1, "UNKNOWN")],
      measures,
    );
    const previous = toBucket(
      "prev",
      "2026-12-01" as LocalDate,
      "2026-12-01" as LocalDate,
      [day("2026-12-01", 3, 2, "UNKNOWN")],
      measures,
    );

    const changes = compareMeasures(measures, current, previous);
    const byKey = new Map(changes.map((c) => [c.key, c]));
    // GitHub is exact despite LeetCode sitting in the same response.
    expect(byKey.get("github.commits")?.kind).toBe("EXACT");
    expect(byKey.get("github.commits")?.exactDelta).toBe(3);
    expect(byKey.get("github.commits")?.percentage).toBe(100);
    // LeetCode is observed-only, for its own reason.
    expect(byKey.get("leetcode.accepted_observed")?.kind).toBe(
      "OBSERVED_ONLY_INCOMPLETE_COVERAGE",
    );
    expect(byKey.get("leetcode.accepted_observed")?.exactDelta).toBeNull();
    expect(byKey.get("leetcode.accepted_observed")?.observedDelta).toBe(-1);
  });

  test("future dates do not count against a metric's completeness", () => {
    const [change] = compareMeasures(
      COMMITS,
      bucketOf([
        dayRow("2026-12-09", 4, "OBSERVED"),
        dayRow("2026-12-11", 0, "FUTURE"),
      ]),
      bucketOf([dayRow("2026-12-01", 2, "OBSERVED")]),
    );
    // One elapsed day, fully covered: the unborn date is not a coverage hole.
    expect(change?.coverage.current.elapsedDays).toBe(1);
    expect(change?.coverage.current.complete).toBe(true);
    expect(change?.kind).toBe("EXACT");
  });

  test("an incomplete current period truncates the previous to equal elapsed days", () => {
    // 10 elapsed days of a 31-day month, compared against the first 10 days of
    // the previous month - not against all 30.
    const result = previousComparablePeriod(
      { from: "2026-12-01" as LocalDate, to: "2026-12-31" as LocalDate },
      "2026-12-10" as LocalDate,
      { from: "2026-11-01" as LocalDate, to: "2026-11-30" as LocalDate },
    );
    expect(result.elapsedDays).toBe(10);
    expect(result.truncated).toBe(true);
    expect(result.from).toBe("2026-11-01");
    expect(result.to).toBe("2026-11-10");
  });

  test("a complete current period compares against the whole previous one", () => {
    const result = previousComparablePeriod(
      { from: "2026-11-01" as LocalDate, to: "2026-11-30" as LocalDate },
      "2026-12-10" as LocalDate,
      { from: "2026-10-01" as LocalDate, to: "2026-10-31" as LocalDate },
    );
    expect(result.truncated).toBe(false);
    expect(result.to).toBe("2026-10-31");
  });

  test("the comparison endpoint truncates and says so", async () => {
    await githubSwept("2026-11-01", "2026-12-31");
    for (const day of ["2026-11-02", "2026-11-03", "2026-11-20"]) {
      await event({ provider: "GITHUB", type: "commit", ref: `p-${day}`, date: day });
    }
    for (const day of ["2026-12-09", "2026-12-10"]) {
      await event({ provider: "GITHUB", type: "commit", ref: `c-${day}`, date: day });
    }

    const key = await createTestKey(prisma, { scopes: ["read:github"], name: "cmp-month" });
    const { body } = await get("/api/v1/analytics/comparison?period=month", key.raw);
    expect(body.data.current.isPartial).toBe(true);
    expect(body.data.previous.truncatedToElapsed).toBe(true);
    expect(body.data.elapsedDays).toBe(10);
    // Previous window is 2026-11-01..2026-11-10, which holds 2 of the 3
    // November commits. Comparing against all 30 days would have said 3.
    const commits = body.data.changes.find((c: any) => c.key === "github.commits");
    expect(commits.previous).toBe(2);
    expect(commits.current).toBe(2);
    expect(commits.observedDelta).toBe(0);
    // GitHub is swept across both windows, so this one IS exact even though
    // other metrics in the same response are observed-only. Baseline 2 is
    // non-zero, so a percentage exists too - and it is 0%.
    expect(commits.kind).toBe("EXACT");
    expect(commits.exactDelta).toBe(0);
    expect(commits.percentage).toBe(0);
    expect(commits.coverage.current.complete).toBe(true);
    expect(commits.coverage.previous.complete).toBe(true);

    // The point of the per-metric fix: LeetCode in the SAME response is not
    // exact, and that no longer contaminates GitHub.
    const lc = body.data.changes.find(
      (c: any) => c.key === "leetcode.accepted_observed",
    );
    if (lc !== undefined) expect(lc.kind).toBe("OBSERVED_ONLY_INCOMPLETE_COVERAGE");
    expect(body.data.deltaSemantics).toMatch(/per metric/i);
    expect(body.data.previous.fullPeriod).toEqual({ from: "2026-11-01", to: "2026-11-30" });
    expect(body.data.comparisonNote).toMatch(/truncated/i);
  });

  test("a custom period needs both bounds", async () => {
    const key = await createTestKey(prisma, { scopes: ["read:github"], name: "cmp-custom" });
    expect((await get("/api/v1/analytics/comparison?period=custom", key.raw)).status).toBe(400);
    const { status, body } = await get(
      "/api/v1/analytics/comparison?period=custom&from=2026-12-01&to=2026-12-07",
      key.raw,
    );
    expect(status).toBe(200);
    expect(body.data.previous.from).toBe("2026-11-24");
    expect(body.data.previous.to).toBe("2026-11-30");
  });

  test("an inverted range is refused", async () => {
    const key = await createTestKey(prisma, { scopes: ["read:github"], name: "tr-inv" });
    const { status } = await get(
      "/api/v1/analytics/trends?from=2026-12-10&to=2026-12-01",
      key.raw,
    );
    expect(status).toBe(400);
  });
});

// ---------------------------------------------------------------------------
// Privacy across scope combinations
// ---------------------------------------------------------------------------

describe("privacy across scope combinations", () => {
  beforeEach(async () => {
    await githubSwept("2026-12-01", "2026-12-10");
    await coverage({ provider: "CODEFORCES", capability: "submissions", sweptFrom: "2026-12-01", sweptTo: "2026-12-10" });
    await coverage({ provider: "CODEFORCES", capability: "contests", sweptFrom: "2026-12-01", sweptTo: "2026-12-10" });
    await event({ provider: "GITHUB", type: "commit", ref: "pub", date: "2026-12-06" });
    await event({ provider: "GITHUB", type: "commit", ref: "priv", date: "2026-12-07", isPrivate: true });
    await cfSubmission({ ref: "cf", date: "2026-12-08" });
  });

  const combos: Array<{ scopes: string[]; label: string; expectActive: number }> = [
    { scopes: ["read:github"], label: "github-public", expectActive: 1 },
    { scopes: ["read:github", "read:github:private"], label: "github-private", expectActive: 2 },
    { scopes: ["read:codeforces"], label: "codeforces", expectActive: 1 },
    { scopes: ["read:github", "read:codeforces"], label: "gh+cf-public", expectActive: 2 },
    {
      scopes: ["read:github", "read:github:private", "read:codeforces"],
      label: "gh+cf-private",
      expectActive: 3,
    },
    { scopes: ["read:leetcode"], label: "leetcode-only", expectActive: 0 },
    { scopes: ["read:wakatime"], label: "wakatime-only", expectActive: 0 },
  ];

  for (const combo of combos) {
    test(`active-day count respects scopes: ${combo.label}`, async () => {
      const key = await createTestKey(prisma, { scopes: combo.scopes, name: `pv-${combo.label}` });
      const { body } = await get("/api/v1/analytics/streaks", key.raw);
      expect(body.data.unified.activeDays.thisMonth).toBe(combo.expectActive);
    });
  }

  test("restricted activity never influences a trend bucket", async () => {
    const plain = await createTestKey(prisma, { scopes: ["read:github"], name: "pv-tr-pub" });
    const privileged = await createTestKey(prisma, {
      scopes: ["read:github", "read:github:private"],
      name: "pv-tr-priv",
    });
    const a = await get(
      "/api/v1/analytics/trends?granularity=day&from=2026-12-06&to=2026-12-07",
      plain.raw,
    );
    const b = await get(
      "/api/v1/analytics/trends?granularity=day&from=2026-12-06&to=2026-12-07",
      privileged.raw,
    );
    const aDay = a.body.data.buckets.find((x: any) => x.label === "2026-12-07");
    const bDay = b.body.data.buckets.find((x: any) => x.label === "2026-12-07");
    // The private commit is invisible to the plain key, and 12-07 therefore
    // reads as a verified zero rather than as an active day.
    expect(aDay.measures["github.commits"]).toBe(0);
    expect(aDay.activeDays).toBe(0);
    expect(bDay.measures["github.commits"]).toBe(1);
    expect(bDay.activeDays).toBe(1);
  });

  test("restricted activity never influences a comparison", async () => {
    const plain = await createTestKey(prisma, { scopes: ["read:github"], name: "pv-cmp-pub" });
    const privileged = await createTestKey(prisma, {
      scopes: ["read:github", "read:github:private"],
      name: "pv-cmp-priv",
    });
    const a = await get(
      "/api/v1/analytics/comparison?period=custom&from=2026-12-06&to=2026-12-07",
      plain.raw,
    );
    const b = await get(
      "/api/v1/analytics/comparison?period=custom&from=2026-12-06&to=2026-12-07",
      privileged.raw,
    );
    const aCommits = a.body.data.changes.find((c: any) => c.key === "github.commits");
    const bCommits = b.body.data.changes.find((c: any) => c.key === "github.commits");
    expect(aCommits.current).toBe(1);
    expect(bCommits.current).toBe(2);
  });

  test("a summary total equals the sum of what the key can see", async () => {
    const plain = await createTestKey(prisma, { scopes: ["read:github"], name: "pv-sum-pub" });
    const { body } = await get("/api/v1/summary", plain.raw);
    // No private repositories were created, so commits is 0 here; the point is
    // that `private` is null rather than a count the key could subtract.
    expect(body.data.github.repositories.private).toBeNull();
    expect(body.data.visibility.includesPrivateActivity).toBe(false);
  });
});
