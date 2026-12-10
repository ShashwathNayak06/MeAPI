/**
 * Milestone A: unified timeline, heatmap, and coverage semantics.
 *
 * The tests are organised around the ways a unified view can lie:
 *
 *   - counting one act twice because two capabilities describe it
 *   - presenting a placeholder timestamp as a measurement
 *   - rendering "we did not look" and "you did nothing" the same way
 *   - letting a private commit light up a heatmap cell
 *   - letting a total exceed its subtotals and so publish the difference
 *   - repeating or skipping a row across two pages of the same query
 *   - a snapshot claiming it covers the window it was requested over
 */
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { createApp } from "../../src/app.ts";
import { createPrismaClient } from "../../src/db/client.ts";
import { createSilentLogger } from "../../src/lib/logger.ts";
import { resolveDayCoverage, type CapabilityWindow } from "../../src/analytics/day-coverage.ts";
import { resolveVisibility } from "../../src/analytics/visibility.ts";
import {
  endOfLocalMonth,
  endOfLocalWeek,
  localWeekday,
  previousPeriod,
  startOfLocalMonth,
  startOfLocalWeek,
  type LocalDate,
} from "../../src/lib/time.ts";
import { authHeaders, createTestKey, deleteTestKeys, loadTestEnv } from "../helpers/app.ts";
import { assertTestDatabase } from "../helpers/database-guard.ts";

const env = loadTestEnv();
const logger = createSilentLogger();
const prisma = createPrismaClient({ databaseUrl: env.DATABASE_URL });
const { app } = createApp({ env, prisma, logger });

async function get(path: string, key: string) {
  const response = await app.request(`http://localhost${path}`, { headers: authHeaders(key) });
  return { status: response.status, body: (await response.json()) as Record<string, any> };
}

/** Inserts one activity event with sensible defaults. */
async function event(overrides: {
  provider: "GITHUB" | "CODEFORCES" | "LEETCODE" | "WAKATIME";
  type: string;
  externalRef: string;
  localDate: string;
  occurredAt?: string;
  isPrivate?: boolean;
  quantity?: number;
  unit?: string;
  precision?: "EXACT" | "DATE_ONLY";
  provenance?: "PROVIDER_EVENT" | "PROVIDER_DAILY_SUMMARY" | "DERIVED";
  sourceTable?: string;
  domain?: "SOFTWARE_DEVELOPMENT" | "PROBLEM_SOLVING" | "TIME_TRACKING";
}): Promise<void> {
  await prisma.activityEvent.create({
    data: {
      provider: overrides.provider,
      domain: overrides.domain ?? "SOFTWARE_DEVELOPMENT",
      type: overrides.type,
      externalRef: overrides.externalRef,
      occurredAt: new Date(overrides.occurredAt ?? `${overrides.localDate}T06:00:00.000Z`),
      localDate: new Date(`${overrides.localDate}T00:00:00.000Z`),
      title: `${overrides.type} ${overrides.externalRef}`,
      quantity: overrides.quantity ?? 1,
      unit: overrides.unit ?? "count",
      isPrivate: overrides.isPrivate ?? false,
      timestampPrecision: overrides.precision ?? "EXACT",
      provenance: overrides.provenance ?? "PROVIDER_EVENT",
      sourceTable: overrides.sourceTable ?? "github_commits",
      sourceId: overrides.externalRef,
    },
  });
}

/** Declares coverage so days can be classified. */
async function coverage(row: {
  provider: "GITHUB" | "CODEFORCES" | "LEETCODE" | "WAKATIME";
  capability: string;
  kind?: "SNAPSHOT" | "EVENT_HISTORY" | "DAILY_COVERAGE" | "LIFETIME_REPORTED";
  observedFrom?: string;
  observedTo?: string;
  sweptFrom?: string;
  sweptTo?: string;
}): Promise<void> {
  const date = (value?: string): Date | null =>
    value === undefined ? null : new Date(`${value}T00:00:00.000Z`);
  await prisma.providerCoverage.create({
    data: {
      provider: row.provider,
      capability: row.capability,
      coverageKind: row.kind ?? "EVENT_HISTORY",
      earliestSyncedDate: date(row.observedFrom),
      latestSyncedDate: date(row.observedTo),
      sweptFrom: date(row.sweptFrom),
      sweptTo: date(row.sweptTo),
    },
  });
}

async function reset(): Promise<void> {
  await assertTestDatabase(prisma);
  await prisma.$executeRawUnsafe(`
    TRUNCATE TABLE activity_events, provider_coverage, coverage_gaps,
      coding_breakdowns, coding_day_summaries, problem_submissions,
      problem_tags, problems, tags, contest_participations, contests,
      daily_metrics, metric_snapshots, sync_logs, sync_jobs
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

const ALL = ["read:all", "read:github:private", "read:wakatime:projects", "read:system"];

/**
 * Every capability behind a GitHub heatmap measure.
 *
 * A day only rolls up to a single state when EVERY contributing measure can
 * speak for it, so declaring coverage for a subset correctly yields PARTIAL.
 * Tests that mean "fully covered" must list them all.
 */
const GITHUB_MEASURE_CAPABILITIES = ["commits", "pull_requests", "issues"] as const;

// ---------------------------------------------------------------------------
// Calendar boundaries
// ---------------------------------------------------------------------------

describe("calendar boundaries", () => {
  test("weeks run Monday to Sunday", () => {
    // 2026-12-10 is a Thursday.
    expect(localWeekday("2026-12-10" as LocalDate)).toBe(4);
    expect(startOfLocalWeek("2026-12-10" as LocalDate)).toBe("2026-12-07");
    expect(endOfLocalWeek("2026-12-10" as LocalDate)).toBe("2026-12-13");
  });

  test("a Sunday belongs to the week that started the previous Monday", () => {
    // The US Sunday-start convention would put it in the NEXT week, which is
    // why the choice is stated rather than inherited.
    expect(localWeekday("2026-12-13" as LocalDate)).toBe(7);
    expect(startOfLocalWeek("2026-12-13" as LocalDate)).toBe("2026-12-07");
    expect(startOfLocalWeek("2026-12-14" as LocalDate)).toBe("2026-12-14");
  });

  test("a week spanning a month boundary is still Monday to Sunday", () => {
    expect(startOfLocalWeek("2026-12-02" as LocalDate)).toBe("2026-11-30");
    expect(endOfLocalWeek("2026-11-30" as LocalDate)).toBe("2026-12-06");
  });

  test("month ends are correct, leap February included", () => {
    expect(endOfLocalMonth("2026-02-10" as LocalDate)).toBe("2026-02-28");
    // 2028 is a leap year; 2100 is not, despite being divisible by 4.
    expect(endOfLocalMonth("2028-02-01" as LocalDate)).toBe("2028-02-29");
    expect(endOfLocalMonth("2100-02-01" as LocalDate)).toBe("2100-02-28");
    expect(endOfLocalMonth("2026-12-31" as LocalDate)).toBe("2026-12-31");
    expect(startOfLocalMonth("2026-12-31" as LocalDate)).toBe("2026-12-01");
  });

  test("a leap day is a real date in a leap year's week", () => {
    expect(localWeekday("2028-02-29" as LocalDate)).toBe(2);
    expect(startOfLocalWeek("2028-02-29" as LocalDate)).toBe("2028-02-28");
  });

  test("the previous period matches LENGTH, not calendar unit", () => {
    // Comparing a 10-day stretch against a whole previous month is the
    // comparison error requirement 6 forbids.
    expect(previousPeriod("2026-12-01" as LocalDate, "2026-12-10" as LocalDate)).toEqual({
      from: "2026-11-21",
      to: "2026-11-30",
    });
    // Across a year boundary.
    expect(previousPeriod("2027-01-01" as LocalDate, "2027-01-07" as LocalDate)).toEqual({
      from: "2026-12-25",
      to: "2026-12-31",
    });
  });
});

// ---------------------------------------------------------------------------
// Day coverage: unknown is not zero
// ---------------------------------------------------------------------------

describe("day coverage", () => {
  const swept: CapabilityWindow = {
    provider: "GITHUB",
    capability: "commits",
    observedFrom: "2026-12-05" as LocalDate,
    observedTo: "2026-12-08" as LocalDate,
    sweptFrom: "2026-12-01" as LocalDate,
    sweptTo: "2026-12-10" as LocalDate,
    gaps: [],
    limitations: [],
    canEstablishAbsence: true,
  };
  // "Today" for these unit cases: every date below is historical relative to
  // it, so FUTURE never interferes.
  const TODAY = "2026-12-31" as LocalDate;

  test("a swept day with no activity is a VERIFIED ZERO", () => {
    // 2026-12-09 was looked at and had nothing. That is a measurement.
    expect(resolveDayCoverage([swept], "2026-12-09" as LocalDate, false, TODAY)).toBe("VERIFIED_ZERO");
  });

  test("an unswept day with no activity is UNKNOWN, never zero", () => {
    // 2026-11-20 was never looked at. The absence means nothing.
    expect(resolveDayCoverage([swept], "2026-11-20" as LocalDate, false, TODAY)).toBe("UNKNOWN");
  });

  test("an unresolved gap outranks both ranges", () => {
    const gapped: CapabilityWindow = {
      ...swept,
      gaps: [{ from: "2026-12-03" as LocalDate, to: "2026-12-04" as LocalDate }],
    };
    // Inside the swept window, but we know we failed to fetch it.
    expect(resolveDayCoverage([gapped], "2026-12-03" as LocalDate, false, TODAY)).toBe("UNKNOWN");
    expect(resolveDayCoverage([gapped], "2026-12-05" as LocalDate, false, TODAY)).toBe("VERIFIED_ZERO");
  });

  test("data outside any recorded sweep still counts as examined", () => {
    // Codeforces serves its whole submission history in one call, so data
    // exists before the requested window ever started.
    const unswept: CapabilityWindow = {
      ...swept,
      observedFrom: "2026-01-19" as LocalDate,
      observedTo: "2026-09-06" as LocalDate,
      sweptFrom: "2026-09-10" as LocalDate,
      sweptTo: "2026-12-10" as LocalDate,
    };
    expect(resolveDayCoverage([unswept], "2026-03-01" as LocalDate, false, TODAY)).toBe("VERIFIED_ZERO");
    expect(resolveDayCoverage([unswept], "2025-06-01" as LocalDate, false, TODAY)).toBe("UNKNOWN");
  });

  test("a metric from two capabilities is PARTIAL when only one covers the day", () => {
    const other: CapabilityWindow = {
      ...swept,
      provider: "LEETCODE",
      capability: "contests",
      sweptFrom: "2026-12-08" as LocalDate,
      sweptTo: "2026-12-10" as LocalDate,
      observedFrom: null,
      observedTo: null,
    };
    // 2026-12-02: GitHub swept it, LeetCode did not.
    expect(resolveDayCoverage([swept, other], "2026-12-02" as LocalDate, false, TODAY)).toBe("PARTIAL");
    // 2026-12-09: both swept it.
    expect(resolveDayCoverage([swept, other], "2026-12-09" as LocalDate, false, TODAY)).toBe(
      "VERIFIED_ZERO",
    );
  });

  test("no coverage at all is UNKNOWN, not zero", () => {
    expect(resolveDayCoverage([], "2026-12-09" as LocalDate, false, TODAY)).toBe("UNKNOWN");
  });
});

// ---------------------------------------------------------------------------
// Visibility: authorization before aggregation
// ---------------------------------------------------------------------------

describe("visibility resolution", () => {
  test("provider scopes decide which providers are readable", () => {
    const v = resolveVisibility(["read:codeforces"]);
    expect(v.providers).toEqual(["CODEFORCES"]);
    expect(v.includePrivate).toBe(false);
  });

  test("read:all grants every provider", () => {
    expect(resolveVisibility(["read:all"]).providers).toEqual([
      "GITHUB",
      "CODEFORCES",
      "LEETCODE",
      "WAKATIME",
    ]);
  });

  test("private activity needs its own scope", () => {
    expect(resolveVisibility(["read:github"]).includePrivate).toBe(false);
    expect(resolveVisibility(["read:github", "read:github:private"]).includePrivate).toBe(true);
  });

  test("no provider scope means nothing is readable", () => {
    expect(resolveVisibility(["read:system"]).providers).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Timeline
// ---------------------------------------------------------------------------

describe("GET /activity", () => {
  test("aggregates across providers in deterministic order", async () => {
    await event({ provider: "GITHUB", type: "commit", externalRef: "a", localDate: "2026-12-09", occurredAt: "2026-12-09T10:00:00Z" });
    await event({ provider: "CODEFORCES", type: "problem_solved", externalRef: "b", localDate: "2026-12-09", occurredAt: "2026-12-09T11:00:00Z", domain: "PROBLEM_SOLVING", sourceTable: "problem_submissions" });
    await event({ provider: "LEETCODE", type: "contest", externalRef: "c", localDate: "2026-12-08", occurredAt: "2026-12-08T09:00:00Z", domain: "PROBLEM_SOLVING", sourceTable: "contest_participations" });

    const key = await createTestKey(prisma, { scopes: ALL, name: "act-all" });
    const { status, body } = await get("/api/v1/activity", key.raw);
    expect(status).toBe(200);
    // Newest first.
    expect(body.data.entries.map((e: any) => e.externalRef ?? e.source.naturalKey)).toEqual([
      "b",
      "a",
      "c",
    ]);
    expect(new Set(body.data.entries.map((e: any) => e.provider))).toEqual(
      new Set(["GITHUB", "CODEFORCES", "LEETCODE"]),
    );
  });

  test("keyset pagination never repeats or skips a row on tied timestamps", async () => {
    // Twelve events sharing ONE timestamp - the case an occurredAt-only cursor
    // gets wrong.
    for (let index = 0; index < 12; index += 1) {
      await event({
        provider: "GITHUB",
        type: "commit",
        externalRef: `sha-${String(index).padStart(2, "0")}`,
        localDate: "2026-12-09",
        occurredAt: "2026-12-09T10:00:00Z",
      });
    }
    const key = await createTestKey(prisma, { scopes: ALL, name: "act-page" });

    const seen: string[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 10; page += 1) {
      const suffix = cursor === null ? "" : `&cursor=${encodeURIComponent(cursor)}`;
      const { body } = await get(`/api/v1/activity?limit=5${suffix}`, key.raw);
      seen.push(...body.data.entries.map((e: any) => e.source.naturalKey));
      cursor = body.data.pagination.nextCursor;
      if (cursor === null) break;
    }
    expect(seen).toHaveLength(12);
    expect(new Set(seen).size).toBe(12);
  });

  test("a malformed cursor is a 400, not a silent reset to page one", async () => {
    const key = await createTestKey(prisma, { scopes: ALL, name: "act-badcur" });
    const { status } = await get("/api/v1/activity?cursor=not-a-cursor", key.raw);
    expect(status).toBe(400);
  });

  test("a date-only record reports occurredAt as null", async () => {
    await event({
      provider: "WAKATIME",
      type: "coding_time",
      externalRef: "2026-12-09",
      localDate: "2026-12-09",
      quantity: 3600,
      unit: "seconds",
      precision: "DATE_ONLY",
      provenance: "PROVIDER_DAILY_SUMMARY",
      sourceTable: "coding_day_summaries",
      domain: "TIME_TRACKING",
    });
    const key = await createTestKey(prisma, { scopes: ALL, name: "act-dateonly" });
    const { body } = await get("/api/v1/activity", key.raw);
    const entry = body.data.entries[0];
    // Null, not a plausible midnight: the day has no moment.
    expect(entry.occurredAt).toBeNull();
    expect(entry.localDate).toBe("2026-12-09");
    expect(entry.timestampPrecision).toBe("DATE_ONLY");
    expect(entry.provenance).toBe("PROVIDER_DAILY_SUMMARY");
    expect(entry.unit).toBe("seconds");
  });

  test("an exact record keeps its instant", async () => {
    await event({ provider: "GITHUB", type: "commit", externalRef: "x", localDate: "2026-12-09", occurredAt: "2026-12-09T10:34:56Z" });
    const key = await createTestKey(prisma, { scopes: ALL, name: "act-exact" });
    const { body } = await get("/api/v1/activity", key.raw);
    expect(body.data.entries[0].occurredAt).toBe("2026-12-09T10:34:56.000Z");
    expect(body.data.entries[0].timestampPrecision).toBe("EXACT");
  });

  test("provenance names a real table, not the literal string 'provider'", async () => {
    await event({ provider: "CODEFORCES", type: "problem_solved", externalRef: "s1", localDate: "2026-12-09", domain: "PROBLEM_SOLVING", sourceTable: "problem_submissions" });
    const key = await createTestKey(prisma, { scopes: ALL, name: "act-prov" });
    const { body } = await get("/api/v1/activity", key.raw);
    expect(body.data.entries[0].source).toEqual({
      table: "problem_submissions",
      naturalKey: "s1",
    });
  });

  test("one act produces one entry - no cross-capability duplication", async () => {
    // A contest and its rating change are the same act (D42): the event
    // carries the rating delta rather than being emitted twice.
    await prisma.activityEvent.create({
      data: {
        provider: "CODEFORCES",
        domain: "PROBLEM_SOLVING",
        type: "contest",
        externalRef: "1801",
        occurredAt: new Date("2026-12-09T14:35:00Z"),
        localDate: new Date("2026-12-09T00:00:00.000Z"),
        title: "Codeforces Round 860",
        quantity: 1,
        unit: "count",
        sourceTable: "contest_participations",
        sourceId: "1801",
        providerMetadata: { oldRating: 1400, newRating: 1456, ratingChange: 56 },
      },
    });
    const key = await createTestKey(prisma, { scopes: ALL, name: "act-dedup" });
    const { body } = await get("/api/v1/activity", key.raw);
    const contests = body.data.entries.filter((e: any) => e.type === "contest");
    expect(contests).toHaveLength(1);
    // The rating change travels WITH the contest rather than as a second row.
    expect(contests[0].metadata.ratingChange).toBe(56);
  });

  test("re-projecting the same act is a silent no-op, not a duplicate", async () => {
    // Exactly what the engine does: createMany with skipDuplicates, leaning on
    // the (provider, type, external_ref) unique constraint. Asserting the
    // rejection of a bare create() instead would leave an aborted statement
    // holding a lock that blocks the next test's TRUNCATE.
    const row = {
      provider: "GITHUB" as const,
      domain: "SOFTWARE_DEVELOPMENT" as const,
      type: "commit",
      externalRef: "dup",
      occurredAt: new Date("2026-12-09T06:00:00.000Z"),
      localDate: new Date("2026-12-09T00:00:00.000Z"),
      title: "commit dup",
      sourceTable: "github_commits",
      sourceId: "dup",
    };
    await prisma.activityEvent.createMany({ data: [row], skipDuplicates: true });
    await prisma.activityEvent.createMany({ data: [row, row], skipDuplicates: true });
    expect(await prisma.activityEvent.count()).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Privacy: before aggregation
// ---------------------------------------------------------------------------

describe("privacy on unified endpoints", () => {
  beforeEach(async () => {
    await event({ provider: "GITHUB", type: "commit", externalRef: "pub-1", localDate: "2026-12-09" });
    await event({ provider: "GITHUB", type: "commit", externalRef: "pub-2", localDate: "2026-12-09" });
    await event({ provider: "GITHUB", type: "commit", externalRef: "priv-1", localDate: "2026-12-08", isPrivate: true });
    await event({ provider: "GITHUB", type: "commit", externalRef: "priv-2", localDate: "2026-12-07", isPrivate: true });
    // Both GitHub measures, so the day rolls up to a single state rather than
    // PARTIAL - the heatmap is deliberately pessimistic when one contributing
    // capability has never run.
    for (const capability of GITHUB_MEASURE_CAPABILITIES) {
      await coverage({
        provider: "GITHUB",
        capability,
        observedFrom: "2026-12-07",
        observedTo: "2026-12-09",
        sweptFrom: "2026-12-01",
        sweptTo: "2026-12-10",
      });
    }
  });

  test("private events are absent without read:github:private", async () => {
    const key = await createTestKey(prisma, { scopes: ["read:github"], name: "act-pub" });
    const { body } = await get("/api/v1/activity", key.raw);
    expect(body.data.entries).toHaveLength(2);
    expect(body.data.entries.every((e: any) => e.visibility === "PUBLIC")).toBe(true);
    expect(body.data.visibility.includesPrivateActivity).toBe(false);
  });

  test("a heatmap cell is never lit by a private commit alone", async () => {
    const key = await createTestKey(prisma, { scopes: ["read:github"], name: "act-hm-pub" });
    const { body } = await get(
      "/api/v1/activity/heatmap?from=2026-12-07&to=2026-12-09",
      key.raw,
    );
    const byDate = new Map(body.data.days.map((d: any) => [d.date, d]));
    // 2026-12-08 and 07 had ONLY private commits, so they must read as
    // verified zero - not as active, which would publish their existence.
    expect((byDate.get("2026-12-08") as any).qualifyingActivity).toBe(false);
    expect((byDate.get("2026-12-08") as any).overallCoverage).toBe("VERIFIED_ZERO");
    expect((byDate.get("2026-12-09") as any).qualifyingActivity).toBe(true);
  });

  test("the total equals the visible subtotal, so nothing leaks by subtraction", async () => {
    const publicKey = await createTestKey(prisma, { scopes: ["read:github"], name: "act-sub-pub" });
    const privateKey = await createTestKey(prisma, {
      scopes: ["read:github", "read:github:private"],
      name: "act-sub-priv",
    });

    const pub = await get("/api/v1/activity/heatmap?from=2026-12-07&to=2026-12-09", publicKey.raw);
    const priv = await get("/api/v1/activity/heatmap?from=2026-12-07&to=2026-12-09", privateKey.raw);

    // 2 public, 4 total. The public key's TOTAL is 2 - not 4 with a subtotal
    // of 2, which would publish "there are 2 private commits".
    expect(pub.body.data.totals["github.commits"]).toBe(2);
    expect(priv.body.data.totals["github.commits"]).toBe(4);
    const sumOfDays = pub.body.data.days.reduce(
      (total: number, day: any) => total + day.measures["github.commits"],
      0,
    );
    expect(sumOfDays).toBe(pub.body.data.totals["github.commits"]);
  });

  test("a provider scope confines a unified endpoint to that provider", async () => {
    await event({ provider: "CODEFORCES", type: "problem_solved", externalRef: "cf-1", localDate: "2026-12-09", domain: "PROBLEM_SOLVING", sourceTable: "problem_submissions" });
    const key = await createTestKey(prisma, { scopes: ["read:codeforces"], name: "act-cfonly" });
    const { body } = await get("/api/v1/activity", key.raw);
    expect(body.data.entries.every((e: any) => e.provider === "CODEFORCES")).toBe(true);
    expect(body.data.visibility.providers).toEqual(["CODEFORCES"]);
  });

  test("an explicit provider filter cannot widen the key's entitlement", async () => {
    const key = await createTestKey(prisma, { scopes: ["read:codeforces"], name: "act-widen" });
    // Asking for GitHub on a codeforces-only key yields nothing rather than
    // revealing whether GitHub data exists.
    const { status, body } = await get("/api/v1/activity?provider=GITHUB", key.raw);
    expect(status).toBe(200);
    expect(body.data.entries).toEqual([]);
  });

  test("a key with no provider scope gets 403, not an empty 200", async () => {
    const key = await createTestKey(prisma, { scopes: ["read:system"], name: "act-blind" });
    for (const path of [
      "/api/v1/activity",
      "/api/v1/activity/today",
      "/api/v1/activity/weekly",
      "/api/v1/activity/monthly",
      "/api/v1/activity/timeline",
      "/api/v1/activity/heatmap",
    ]) {
      expect((await get(path, key.raw)).status).toBe(403);
    }
  });
});

// ---------------------------------------------------------------------------
// Heatmap
// ---------------------------------------------------------------------------

describe("GET /activity/heatmap", () => {
  test("units stay separate and are never combined into a score", async () => {
    await event({ provider: "GITHUB", type: "commit", externalRef: "c1", localDate: "2026-12-09" });
    await prisma.codingDaySummary.create({
      data: {
        provider: "WAKATIME",
        date: new Date("2026-12-09T00:00:00.000Z"),
        totalSeconds: 7200,
        isFinalized: true,
      },
    });
    for (const capability of GITHUB_MEASURE_CAPABILITIES) {
      await coverage({ provider: "GITHUB", capability, sweptFrom: "2026-12-09", sweptTo: "2026-12-09" });
    }
    await coverage({ provider: "WAKATIME", capability: "daily_summaries", kind: "DAILY_COVERAGE", sweptFrom: "2026-12-09", sweptTo: "2026-12-09" });

    const key = await createTestKey(prisma, { scopes: ALL, name: "hm-units" });
    const { body } = await get("/api/v1/activity/heatmap?from=2026-12-09&to=2026-12-09", key.raw);
    const day = body.data.days[0];

    expect(day.measures["github.commits"]).toBe(1);
    expect(day.measures["wakatime.coding_seconds"]).toBe(7200);
    // No combined score exists, and the response says the units are not
    // comparable. 1 + 7200 is 7201 of nothing.
    expect(body.data.unitsAreNotComparable).toBe(true);
    expect(Object.keys(day.measures)).not.toContain("score");
    expect(Object.keys(day.measures)).not.toContain("total");
    const units = new Set(body.data.measures.map((m: any) => m.unit));
    expect(units).toEqual(new Set(["count", "seconds"]));
  });

  test("every day carries a coverage state and none is blank", async () => {
    for (const capability of GITHUB_MEASURE_CAPABILITIES) {
      await coverage({ provider: "GITHUB", capability, sweptFrom: "2026-12-05", sweptTo: "2026-12-07" });
    }
    const key = await createTestKey(prisma, { scopes: ["read:github"], name: "hm-cov" });
    const { body } = await get("/api/v1/activity/heatmap?from=2026-12-03&to=2026-12-09", key.raw);

    expect(body.data.days).toHaveLength(7);
    for (const day of body.data.days) {
      expect(["OBSERVED", "VERIFIED_ZERO", "PARTIAL", "UNKNOWN"]).toContain(day.overallCoverage);
    }
    const byDate = new Map(body.data.days.map((d: any) => [d.date, d.overallCoverage]));
    // Swept: measured zero. Unswept: unknown. Both have zero commits.
    expect(byDate.get("2026-12-06")).toBe("VERIFIED_ZERO");
    expect(byDate.get("2026-12-03")).toBe("UNKNOWN");
    expect(byDate.get("2026-12-09")).toBe("UNKNOWN");
    expect(body.data.summary.daysUnknown).toBe(4);
    expect(body.data.summary.daysVerifiedZero).toBe(3);
    // The four coverage states partition the range exactly; daysWithActivity
    // is orthogonal and deliberately not part of the sum.
    const s = body.data.summary;
    expect(s.daysObserved + s.daysVerifiedZero + s.daysPartial + s.daysUnknown).toBe(
      s.daysInRange,
    );
    expect(s.coverageStatesPartitionTheRange).toBe(true);
  });

  test("unknown stretches are reported as ranges, not 365 entries", async () => {
    for (const capability of GITHUB_MEASURE_CAPABILITIES) {
      await coverage({ provider: "GITHUB", capability, sweptFrom: "2026-12-08", sweptTo: "2026-12-10" });
    }
    const key = await createTestKey(prisma, { scopes: ["read:github"], name: "hm-ranges" });
    const { body } = await get("/api/v1/activity/heatmap?from=2026-12-01&to=2026-12-10", key.raw);
    expect(body.data.summary.unknownRanges).toEqual([{ from: "2026-12-01", to: "2026-12-07" }]);
  });

  test("a calendar year is accepted and bounded", async () => {
    const key = await createTestKey(prisma, { scopes: ["read:github"], name: "hm-year" });
    const { status, body } = await get("/api/v1/activity/heatmap?year=2026", key.raw);
    expect(status).toBe(200);
    expect(body.data.from).toBe("2026-01-01");
    expect(body.data.to).toBe("2026-12-31");
    expect(body.data.days).toHaveLength(365);
  });

  test("a leap year returns 366 days", async () => {
    const key = await createTestKey(prisma, { scopes: ["read:github"], name: "hm-leap" });
    const { body } = await get("/api/v1/activity/heatmap?year=2028", key.raw);
    expect(body.data.days).toHaveLength(366);
  });

  test("an oversized range is refused rather than served slowly", async () => {
    const key = await createTestKey(prisma, { scopes: ["read:github"], name: "hm-big" });
    const { status, body } = await get(
      "/api/v1/activity/heatmap?from=2020-01-01&to=2026-12-31",
      key.raw,
    );
    expect(status).toBe(400);
    expect(JSON.stringify(body)).toMatch(/maximum is 732/);
  });

  test("Codeforces total and accepted submissions are separate measures", async () => {
    const problem = await prisma.problem.create({
      data: { provider: "CODEFORCES", externalId: "1-A", title: "T", difficulty: "UNKNOWN" },
    });
    for (const [ref, accepted] of [["s1", true], ["s2", false], ["s3", false]] as const) {
      await prisma.problemSubmission.create({
        data: {
          provider: "CODEFORCES",
          externalId: ref,
          problemId: problem.id,
          submittedAt: new Date("2026-12-09T10:00:00Z"),
          localDate: new Date("2026-12-09T00:00:00.000Z"),
          verdict: accepted ? "ACCEPTED" : "WRONG_ANSWER",
          rawVerdict: accepted ? "OK" : "WRONG_ANSWER",
          isAccepted: accepted,
        },
      });
    }
    await coverage({ provider: "CODEFORCES", capability: "submissions", sweptFrom: "2026-12-09", sweptTo: "2026-12-09" });

    const key = await createTestKey(prisma, { scopes: ["read:codeforces"], name: "hm-cf" });
    const { body } = await get("/api/v1/activity/heatmap?from=2026-12-09&to=2026-12-09", key.raw);
    expect(body.data.days[0].measures["codeforces.submissions"]).toBe(3);
    expect(body.data.days[0].measures["codeforces.accepted"]).toBe(1);
  });

  test("a WakaTime zero day is VERIFIED_ZERO, an absent day is UNKNOWN", async () => {
    await prisma.codingDaySummary.create({
      data: {
        provider: "WAKATIME",
        date: new Date("2026-12-09T00:00:00.000Z"),
        totalSeconds: 0,
        isFinalized: true,
      },
    });
    await coverage({
      provider: "WAKATIME",
      capability: "daily_summaries",
      kind: "DAILY_COVERAGE",
      sweptFrom: "2026-12-09",
      sweptTo: "2026-12-09",
    });
    const key = await createTestKey(prisma, { scopes: ["read:wakatime"], name: "hm-wk" });
    const { body } = await get("/api/v1/activity/heatmap?from=2026-12-08&to=2026-12-09", key.raw);
    const byDate = new Map(body.data.days.map((d: any) => [d.date, d]));
    expect((byDate.get("2026-12-09") as any).measures["wakatime.coding_seconds"]).toBe(0);
    expect((byDate.get("2026-12-09") as any).overallCoverage).toBe("VERIFIED_ZERO");
    // No row and no sweep for the 8th: unknown, not a measured zero.
    expect((byDate.get("2026-12-08") as any).overallCoverage).toBe("UNKNOWN");
  });

  test("only the visible providers' measures appear", async () => {
    const key = await createTestKey(prisma, { scopes: ["read:codeforces"], name: "hm-scope" });
    const { body } = await get("/api/v1/activity/heatmap?from=2026-12-09&to=2026-12-09", key.raw);
    const keys = body.data.measures.map((m: any) => m.key);
    expect(keys).toContain("codeforces.submissions");
    expect(keys).not.toContain("github.commits");
    expect(keys).not.toContain("wakatime.coding_seconds");
  });
});

// ---------------------------------------------------------------------------
// Period endpoints
// ---------------------------------------------------------------------------

describe("period endpoints", () => {
  test("today, weekly and monthly all declare the period partial", async () => {
    const key = await createTestKey(prisma, { scopes: ALL, name: "per-partial" });
    for (const path of ["today", "weekly", "monthly"]) {
      const { body } = await get(`/api/v1/activity/${path}`, key.raw);
      // The current period is always in progress, so its totals are a lower
      // bound and must not be compared with a completed period.
      expect(body.data.period.isPartial).toBe(true);
      expect(body.data.period.partialNote).toMatch(/still in progress/i);
    }
  });

  test("the weekly period is a Monday-Sunday span of exactly 7 days", async () => {
    const key = await createTestKey(prisma, { scopes: ALL, name: "per-week" });
    const { body } = await get("/api/v1/activity/weekly", key.raw);
    expect(localWeekday(body.data.period.from as LocalDate)).toBe(1);
    expect(localWeekday(body.data.period.to as LocalDate)).toBe(7);
  });

  test("the monthly period spans the whole calendar month", async () => {
    const key = await createTestKey(prisma, { scopes: ALL, name: "per-month" });
    const { body } = await get("/api/v1/activity/monthly", key.raw);
    expect(body.data.period.from.endsWith("-01")).toBe(true);
    expect(body.data.period.to).toBe(endOfLocalMonth(body.data.period.from as LocalDate));
  });

  test("/activity/timeline groups the same rows by day", async () => {
    await event({ provider: "GITHUB", type: "commit", externalRef: "g1", localDate: "2026-12-09" });
    await event({ provider: "GITHUB", type: "commit", externalRef: "g2", localDate: "2026-12-09" });
    await event({ provider: "GITHUB", type: "commit", externalRef: "g3", localDate: "2026-12-08" });
    const key = await createTestKey(prisma, { scopes: ALL, name: "tl-group" });
    const { body } = await get("/api/v1/activity/timeline", key.raw);
    expect(body.data.days.map((d: any) => [d.date, d.count])).toEqual([
      ["2026-12-09", 2],
      ["2026-12-08", 1],
    ]);
    expect(body.data.days[0].byProvider).toEqual({ GITHUB: 2 });
    expect(body.data.days[0].byType).toEqual({ commit: 2 });
  });
});

// ---------------------------------------------------------------------------
// Coverage semantics correction (requirement 11)
// ---------------------------------------------------------------------------

describe("coverage semantics", () => {
  test("a snapshot's coverage is its snapshot date, not the requested window", async () => {
    await coverage({
      provider: "GITHUB",
      capability: "profile",
      kind: "SNAPSHOT",
      observedFrom: "2026-12-10",
      observedTo: "2026-12-10",
    });
    const row = await prisma.providerCoverage.findFirstOrThrow({
      where: { provider: "GITHUB", capability: "profile" },
    });
    expect(row.coverageKind).toBe("SNAPSHOT");
    // One date, and no swept window: a snapshot looks at "now", not a range.
    expect(row.earliestSyncedDate?.toISOString().slice(0, 10)).toBe("2026-12-10");
    expect(row.latestSyncedDate?.toISOString().slice(0, 10)).toBe("2026-12-10");
    expect(row.sweptFrom).toBeNull();
    expect(row.sweptTo).toBeNull();
  });

  test("the four kinds are distinguishable", async () => {
    await coverage({ provider: "GITHUB", capability: "profile", kind: "SNAPSHOT" });
    await coverage({ provider: "GITHUB", capability: "commits", kind: "EVENT_HISTORY" });
    await coverage({ provider: "GITHUB", capability: "contributions", kind: "DAILY_COVERAGE" });
    await coverage({ provider: "LEETCODE", capability: "profile", kind: "LIFETIME_REPORTED" });

    const kinds = (await prisma.providerCoverage.findMany({ orderBy: { capability: "asc" } })).map(
      (row) => [row.capability, row.coverageKind] as const,
    );
    expect(Object.fromEntries(kinds)).toEqual({
      commits: "EVENT_HISTORY",
      contributions: "DAILY_COVERAGE",
      profile: "LIFETIME_REPORTED",
    });
    // `profile` appears twice with different kinds per provider, which is the
    // point: GitHub's is a snapshot, LeetCode's is a lifetime report.
    const githubProfile = await prisma.providerCoverage.findFirstOrThrow({
      where: { provider: "GITHUB", capability: "profile" },
    });
    expect(githubProfile.coverageKind).toBe("SNAPSHOT");
  });
});
