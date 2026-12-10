/**
 * Phase 3.1 reliability patch.
 *
 * Four properties that a plain "the sync succeeded" signal cannot give you:
 * accurate accounting, live progress, honest coverage caveats, and search
 * windows that split rather than silently truncate.
 */
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { createSyncHarness, resetSyncState } from "../helpers/sync.ts";
import type { LocalDate } from "../../src/lib/time.ts";

const harness = createSyncHarness();

beforeEach(async () => {
  harness.register();
  await resetSyncState(harness.prisma);
});

afterAll(async () => {
  await harness.prisma.$disconnect();
});

const fullSync = (h = harness) =>
  h.engine.run({ provider: "GITHUB", mode: "FULL_BACKFILL", trigger: "MANUAL" });

function codesOf(limitations: unknown): string[] {
  if (!Array.isArray(limitations)) return [];
  return limitations
    .map((entry) => (entry as { code?: unknown }).code)
    .filter((code): code is string => typeof code === "string");
}

describe("accounting: an upsert is not a create", () => {
  test("contribution days are created once, then reported as updated", async () => {
    // Counting an upsert as a create overstates growth and makes an idempotent
    // re-sync look like a fresh import of everything.
    const first = await fullSync();
    const firstDays = first.capabilities.find((o) => o.capability === "contributions");
    expect(firstDays?.created).toBe(4);
    expect(firstDays?.updated).toBe(0);

    const second = await fullSync();
    const secondDays = second.capabilities.find((o) => o.capability === "contributions");
    expect(secondDays?.created).toBe(0);
    expect(secondDays?.updated).toBe(4);
  });

  test("already-present commits are skipped, not recounted as created", async () => {
    await fullSync();
    const again = await fullSync();
    const commits = again.capabilities.find((o) => o.capability === "commits");
    expect(commits?.created).toBe(0);
    expect(commits?.skipped).toBeGreaterThan(0);
  });

  test("repositories are created once and updated thereafter", async () => {
    const first = await fullSync();
    expect(first.capabilities.find((o) => o.capability === "repositories")?.created).toBe(3);

    const again = await fullSync();
    const repos = again.capabilities.find((o) => o.capability === "repositories");
    expect(repos?.created).toBe(0);
    expect(repos?.updated).toBe(3);
  });

  test("failures are tracked separately from skips", async () => {
    const result = await fullSync();
    const job = await harness.prisma.syncJob.findUnique({
      where: { id: result.syncJobId as string },
    });
    // A skip is a deliberate no-op; a failure needs investigating. Collapsing
    // them hides real problems inside a benign-looking number.
    expect(job?.recordsFailed).toBe(0);
    expect(job?.recordsSkipped).toBeGreaterThanOrEqual(0);
  });
});

describe("progress observability", () => {
  test("the job records capability progress and a heartbeat", async () => {
    const result = await fullSync();
    const job = await harness.prisma.syncJob.findUnique({
      where: { id: result.syncJobId as string },
    });
    expect(job?.capabilitiesTotal).toBe(6);
    expect(job?.capabilitiesCompleted).toBe(6);
    expect(job?.heartbeatAt).not.toBeNull();
    // Cleared on completion, so a finished job never looks mid-flight.
    expect(job?.currentCapability).toBeNull();
  });

  test("a partially failed run keeps its counters and names what degraded", async () => {
    const failing = createSyncHarness({
      scenario: {
        failures: [
          { matches: (req) => req.operation === "AuthoredIssues", times: 99, status: 503 },
        ],
      },
      maxAttempts: 1,
    });
    const result = await failing.engine.run({
      provider: "GITHUB",
      mode: "FULL_BACKFILL",
      trigger: "MANUAL",
    });
    const job = await failing.prisma.syncJob.findUnique({
      where: { id: result.syncJobId as string },
    });

    // Diagnostics survive the failure instead of being lost with it.
    expect(job?.status).toBe("PARTIAL_SUCCESS");
    expect(job?.recordsCreated ?? 0).toBeGreaterThan(0);
    expect(job?.degradedCapabilities).toEqual(["issues"]);
    expect(job?.heartbeatAt).not.toBeNull();
    await failing.prisma.$disconnect();
  });

  test("log lines are flushed per capability, not only at the very end", async () => {
    const result = await fullSync();
    const logs = await harness.prisma.syncLog.findMany({
      where: { syncJobId: result.syncJobId as string },
    });
    // Before this, a 50-second backfill wrote nothing until it finished.
    expect(logs.length).toBeGreaterThan(5);
  });
});

describe("coverage limitations", () => {
  test("commits always declare default-branch-only collection", async () => {
    await fullSync();
    const coverage = await harness.prisma.providerCoverage.findUnique({
      where: { provider_capability: { provider: "GITHUB", capability: "commits" } },
    });
    // "Covered" must not be read as "complete": GitHub lists only the default
    // branch, so work on other branches is absent by construction.
    expect(codesOf(coverage?.limitations)).toContain("DEFAULT_BRANCH_ONLY");
  });

  test("an inaccessible repository narrows coverage and says so", async () => {
    const missing = createSyncHarness({
      scenario: {
        failures: [
          { matches: (req) => req.operation === "ListCommits", times: 99, status: 404 },
        ],
      },
      maxAttempts: 1,
    });
    await missing.engine.run({ provider: "GITHUB", mode: "FULL_BACKFILL", trigger: "MANUAL" });
    const coverage = await missing.prisma.providerCoverage.findUnique({
      where: { provider_capability: { provider: "GITHUB", capability: "commits" } },
    });
    expect(codesOf(coverage?.limitations)).toContain("REPOSITORY_INACCESSIBLE");
    await missing.prisma.$disconnect();
  });

  test("an EMPTY repository is not a limitation", async () => {
    // Nothing is missing: the repository genuinely has no commits. Recording a
    // caveat here would cry wolf.
    const empty = createSyncHarness({
      scenario: {
        failures: [
          { matches: (req) => req.operation === "ListCommits", times: 99, status: 409 },
        ],
      },
      maxAttempts: 1,
    });
    await empty.engine.run({ provider: "GITHUB", mode: "FULL_BACKFILL", trigger: "MANUAL" });
    const coverage = await empty.prisma.providerCoverage.findUnique({
      where: { provider_capability: { provider: "GITHUB", capability: "commits" } },
    });
    expect(codesOf(coverage?.limitations)).not.toContain("REPOSITORY_INACCESSIBLE");
    await empty.prisma.$disconnect();
  });

  test("private activity GitHub will not itemise is recorded", async () => {
    await fullSync();
    const coverage = await harness.prisma.providerCoverage.findUnique({
      where: { provider_capability: { provider: "GITHUB", capability: "contributions" } },
    });
    // The fixture reports restrictedContributionsCount: 4.
    expect(codesOf(coverage?.limitations)).toContain("PRIVATE_ACTIVITY_NOT_ITEMISED");
  });

  test("repeated syncs produce one entry per code, not a growing pile", async () => {
    await fullSync();
    await fullSync();
    await fullSync();
    const coverage = await harness.prisma.providerCoverage.findUnique({
      where: { provider_capability: { provider: "GITHUB", capability: "commits" } },
    });
    const codes = codesOf(coverage?.limitations);
    expect(codes.length).toBe(new Set(codes).size);
  });
});

describe("search window splitting", () => {
  test("a saturated window is split into narrower windows", async () => {
    // GitHub serves at most 1,000 search results however you paginate, so a
    // window reporting more is silently truncated. The fix is narrower
    // windows, not more pages.
    const saturated = createSyncHarness({
      scenario: { searchIssueCount: 5000 },
      backfillStartDate: "2026-11-01" as LocalDate,
    });
    await saturated.engine.run({
      provider: "GITHUB",
      mode: "FULL_BACKFILL",
      trigger: "MANUAL",
      capabilities: ["pull_requests"],
    });

    const queries = saturated.mock.requests.filter(
      (r) => r.operation === "AuthoredPullRequests",
    );
    // An un-split window would be one query; splitting produces many.
    expect(queries.length).toBeGreaterThan(5);
    await saturated.prisma.$disconnect();
  });

  test("splitting terminates instead of recursing forever", async () => {
    const saturated = createSyncHarness({
      scenario: { searchIssueCount: 5000 },
      backfillStartDate: "2026-12-01" as LocalDate,
    });
    const result = await saturated.engine.run({
      provider: "GITHUB",
      mode: "FULL_BACKFILL",
      trigger: "MANUAL",
      capabilities: ["pull_requests"],
    });

    // Finishes rather than hanging, and stays within a sane query budget.
    expect(result.status).toBe("SUCCESS");
    const queries = saturated.mock.requests.filter(
      (r) => r.operation === "AuthoredPullRequests",
    );
    expect(queries.length).toBeLessThan(200);
    await saturated.prisma.$disconnect();
  });

  test("a window that still saturates at one day records the truncation", async () => {
    const saturated = createSyncHarness({
      scenario: { searchIssueCount: 5000 },
      backfillStartDate: "2026-12-07" as LocalDate,
    });
    await saturated.engine.run({
      provider: "GITHUB",
      mode: "FULL_BACKFILL",
      trigger: "MANUAL",
      capabilities: ["pull_requests"],
    });

    const coverage = await saturated.prisma.providerCoverage.findUnique({
      where: { provider_capability: { provider: "GITHUB", capability: "pull_requests" } },
    });
    // The loss is recorded rather than hidden behind a successful sync.
    expect(codesOf(coverage?.limitations)).toContain("SEARCH_WINDOW_SATURATED");
    await saturated.prisma.$disconnect();
  });

  test("an unsaturated window is NOT split", async () => {
    // The fixture reports issueCount 2, well under the cap.
    const normal = createSyncHarness({ backfillStartDate: "2026-11-01" as LocalDate });
    await normal.engine.run({
      provider: "GITHUB",
      mode: "FULL_BACKFILL",
      trigger: "MANUAL",
      capabilities: ["pull_requests"],
    });
    const queries = normal.mock.requests.filter((r) => r.operation === "AuthoredPullRequests");
    expect(queries.length).toBe(1);
    await normal.prisma.$disconnect();
  });
});
