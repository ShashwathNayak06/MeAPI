/**
 * Sync engine integration tests against real PostgreSQL.
 *
 * These cover the properties that cannot be unit-tested because they only
 * exist in the database: idempotency via unique constraints, cursor-and-rows
 * atomicity, advisory locking, and coverage bookkeeping.
 */
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { createSyncHarness, resetSyncState, TEST_LOGIN } from "../helpers/sync.ts";

const harness = createSyncHarness();

beforeEach(async () => {
  // Re-register before every test: a test that builds its own harness
  // replaces the shared provider in the global registry.
  harness.register();
  await resetSyncState(harness.prisma);
});

afterAll(async () => {
  await harness.prisma.$disconnect();
});

async function fullSync(h = harness) {
  return h.engine.run({ provider: "GITHUB", mode: "FULL_BACKFILL", trigger: "MANUAL" });
}

describe("a full backfill", () => {
  test("stores repositories, contributions, commits, PRs and issues", async () => {
    const result = await fullSync();
    expect(result.status).toBe("SUCCESS");

    const [repos, days, commits, prs, issues] = await Promise.all([
      harness.prisma.githubRepository.count(),
      harness.prisma.githubContributionDay.count(),
      harness.prisma.githubCommit.count(),
      harness.prisma.githubPullRequest.count(),
      harness.prisma.githubIssue.count(),
    ]);

    expect(repos).toBeGreaterThanOrEqual(3);
    expect(days).toBe(4);
    expect(commits).toBeGreaterThan(0);
    expect(prs).toBe(2);
    expect(issues).toBe(1);
  });

  test("records a job with per-capability outcomes", async () => {
    const result = await fullSync();
    const capabilities = result.capabilities.map((outcome) => outcome.capability);
    expect(capabilities).toEqual([
      "profile",
      "repositories",
      "contributions",
      "commits",
      "pull_requests",
      "issues",
    ]);
    expect(result.capabilities.every((outcome) => outcome.ok)).toBe(true);

    const job = await harness.prisma.syncJob.findUnique({
      where: { id: result.syncJobId as string },
    });
    expect(job?.status).toBe("SUCCESS");
    expect(job?.finishedAt).not.toBeNull();
    expect(job?.recordsCreated ?? 0).toBeGreaterThan(0);
  });

  test("writes a sync log that never contains the token", async () => {
    const result = await fullSync();
    const logs = await harness.prisma.syncLog.findMany({
      where: { syncJobId: result.syncJobId as string },
    });
    expect(logs.length).toBeGreaterThan(0);
    const serialized = JSON.stringify(logs);
    expect(serialized).not.toContain("ghp_");
  });

  test("marks the backfill complete and records coverage per capability", async () => {
    await fullSync();
    const coverage = await harness.prisma.providerCoverage.findMany({
      where: { provider: "GITHUB" },
    });
    const byCapability = new Map(coverage.map((row) => [row.capability, row]));

    // Each capability tracks its OWN coverage and cursor.
    expect(byCapability.has("commits")).toBe(true);
    expect(byCapability.has("contributions")).toBe(true);
    expect(byCapability.get("contributions")?.backfillCompleted).toBe(true);
    expect(byCapability.get("contributions")?.cursor).not.toBeNull();
    // Snapshot capabilities explain why they have no history.
    expect(byCapability.get("repositories")?.historyLimitReason).toContain("snapshot");
  });

  test("updates integration health on success", async () => {
    await fullSync();
    const integration = await harness.prisma.integration.findUnique({
      where: { provider: "GITHUB" },
    });
    expect(integration?.lastSuccessfulSyncAt).not.toBeNull();
    expect(integration?.consecutiveFailures).toBe(0);
    expect(integration?.backoffUntil).toBeNull();
  });
});

describe("idempotency and duplicate commits", () => {
  test("re-running a full sync creates no duplicate rows", async () => {
    await fullSync();
    const first = {
      repos: await harness.prisma.githubRepository.count(),
      commits: await harness.prisma.githubCommit.count(),
      days: await harness.prisma.githubContributionDay.count(),
      prs: await harness.prisma.githubPullRequest.count(),
      events: await harness.prisma.activityEvent.count(),
    };

    await fullSync();
    const second = {
      repos: await harness.prisma.githubRepository.count(),
      commits: await harness.prisma.githubCommit.count(),
      days: await harness.prisma.githubContributionDay.count(),
      prs: await harness.prisma.githubPullRequest.count(),
      events: await harness.prisma.activityEvent.count(),
    };

    expect(second).toEqual(first);
  });

  test("a commit reachable from two branches is stored once", async () => {
    // commits-page2.json deliberately repeats a SHA from page 1, which is what
    // happens when the same commit is reachable from another branch.
    await fullSync();
    const duplicated = await harness.prisma.githubCommit.findMany({
      where: { sha: "aaa1111111111111111111111111111111111111" },
    });
    expect(duplicated.length).toBe(1);
  });

  test("the same SHA in two different repositories is kept separately", async () => {
    // A fork shares SHAs with upstream; keying on sha alone would drop real rows.
    await fullSync();
    const repos = await harness.prisma.githubRepository.findMany({ take: 2 });
    const [a, b] = repos;
    expect(a).toBeDefined();
    expect(b).toBeDefined();

    const sha = "ffff000000000000000000000000000000000000";
    for (const repo of [a!, b!]) {
      await harness.prisma.githubCommit.create({
        data: {
          repositoryId: repo.id,
          sha,
          messageHeadline: "shared sha",
          committedAt: new Date("2026-12-07T00:00:00Z"),
          localDate: new Date("2026-12-07T00:00:00Z"),
          htmlUrl: "https://example.test",
        },
      });
    }
    expect(await harness.prisma.githubCommit.count({ where: { sha } })).toBe(2);
  });

  test("activity events are deduplicated by (provider, type, externalRef)", async () => {
    await fullSync();
    const events = await harness.prisma.activityEvent.findMany({
      where: { type: "commit" },
      select: { externalRef: true },
    });
    expect(new Set(events.map((event) => event.externalRef)).size).toBe(events.length);
  });
});

describe("incremental synchronisation", () => {
  test("an incremental run after a backfill adds nothing new and keeps cursors", async () => {
    await fullSync();
    const before = await harness.prisma.githubCommit.count();
    const cursorBefore = await harness.prisma.providerCoverage.findUnique({
      where: { provider_capability: { provider: "GITHUB", capability: "contributions" } },
    });

    const result = await harness.engine.run({
      provider: "GITHUB",
      mode: "INCREMENTAL",
      trigger: "MANUAL",
    });
    expect(result.status).toBe("SUCCESS");
    expect(await harness.prisma.githubCommit.count()).toBe(before);

    const cursorAfter = await harness.prisma.providerCoverage.findUnique({
      where: { provider_capability: { provider: "GITHUB", capability: "contributions" } },
    });
    // The cursor must not go backwards.
    expect(cursorAfter?.cursor).toBe(cursorBefore?.cursor ?? null);
  });

  test("incremental commits use the per-repository watermark", async () => {
    await fullSync();
    const repo = await harness.prisma.githubRepository.findUnique({
      where: { nameWithOwner: "octo-dev/meapi" },
    });
    // The watermark is the newest commit actually stored.
    expect(repo?.commitCursor).not.toBeNull();

    const fresh = createSyncHarness();
    await fresh.engine.run({ provider: "GITHUB", mode: "INCREMENTAL", trigger: "MANUAL" });
    const sinceParams = fresh.mock.requests
      .filter((request) => request.operation === "ListCommits")
      .map((request) => new URL(request.url).searchParams.get("since"));
    // An incremental run asks GitHub only for commits after the watermark,
    // rather than re-downloading all of history.
    expect(sinceParams.some((since) => since !== null && since.startsWith("2026-12-08"))).toBe(
      true,
    );
    await fresh.prisma.$disconnect();
  });
});

describe("interruption and recovery", () => {
  test("an abort mid-sync leaves committed data and a consistent cursor", async () => {
    const controller = new AbortController();
    let seen = 0;
    const aborting = createSyncHarness({
      scenario: {
        onRequest: (request) => {
          // Abort as soon as the commits phase begins, after repositories and
          // contributions have already committed.
          if (request.operation === "ListCommits") {
            seen += 1;
            if (seen === 1) controller.abort();
          }
        },
      },
    });

    const result = await aborting.engine.run({
      provider: "GITHUB",
      mode: "FULL_BACKFILL",
      trigger: "MANUAL",
      signal: controller.signal,
    });

    // The run stops, but what landed before the abort is still there.
    expect(["PARTIAL_SUCCESS", "FAILED"]).toContain(result.status);
    expect(await aborting.prisma.githubRepository.count()).toBeGreaterThan(0);
    expect(await aborting.prisma.githubContributionDay.count()).toBe(4);

    // And a later run completes the job rather than starting over.
    const resumed = await aborting.engine.run({
      provider: "GITHUB",
      mode: "FULL_BACKFILL",
      trigger: "MANUAL",
    });
    expect(resumed.status).toBe("SUCCESS");
    expect(await aborting.prisma.githubCommit.count()).toBeGreaterThan(0);
    await aborting.prisma.$disconnect();
  });

  test("a failing capability does not advance its cursor", async () => {
    // Contributions fail outright; its cursor must stay null so the next run
    // re-reads the window rather than skipping it.
    const failing = createSyncHarness({
      scenario: {
        failures: [
          { matches: (req) => req.operation === "Contributions", times: 99, status: 500 },
        ],
      },
      maxAttempts: 1,
    });

    const result = await failing.engine.run({
      provider: "GITHUB",
      mode: "FULL_BACKFILL",
      trigger: "MANUAL",
    });
    expect(result.status).toBe("PARTIAL_SUCCESS");

    const coverage = await failing.prisma.providerCoverage.findUnique({
      where: { provider_capability: { provider: "GITHUB", capability: "contributions" } },
    });
    expect(coverage?.cursor ?? null).toBeNull();
    expect(await failing.prisma.githubContributionDay.count()).toBe(0);
    await failing.prisma.$disconnect();
  });

  test("an abandoned RUNNING job is reconciled by the next run", async () => {
    // Simulates a process killed mid-sync: the partial unique index would
    // otherwise block every future run for this provider.
    await harness.prisma.syncJob.create({
      data: {
        provider: "GITHUB",
        mode: "INCREMENTAL",
        trigger: "SCHEDULED",
        status: "RUNNING",
        startedAt: new Date(Date.now() - 3_600_000),
      },
    });

    const result = await fullSync();
    expect(result.status).toBe("SUCCESS");

    const abandoned = await harness.prisma.syncJob.findMany({
      where: { errorKind: "ABANDONED" },
    });
    expect(abandoned.length).toBe(1);
    expect(abandoned[0]?.status).toBe("FAILED");
  });
});

describe("partial provider failure", () => {
  test("one failing capability leaves the others successful", async () => {
    const partial = createSyncHarness({
      scenario: {
        failures: [
          { matches: (req) => req.operation === "AuthoredIssues", times: 99, status: 503 },
        ],
      },
      maxAttempts: 1,
    });

    const result = await partial.engine.run({
      provider: "GITHUB",
      mode: "FULL_BACKFILL",
      trigger: "MANUAL",
    });

    expect(result.status).toBe("PARTIAL_SUCCESS");
    const failed = result.capabilities.filter((outcome) => !outcome.ok);
    expect(failed.map((outcome) => outcome.capability)).toEqual(["issues"]);

    // Everything else still landed.
    expect(await partial.prisma.githubRepository.count()).toBeGreaterThan(0);
    expect(await partial.prisma.githubPullRequest.count()).toBe(2);
    expect(await partial.prisma.githubIssue.count()).toBe(0);

    const job = await partial.prisma.syncJob.findUnique({
      where: { id: result.syncJobId as string },
    });
    expect(job?.status).toBe("PARTIAL_SUCCESS");
    expect(job?.degradedCapabilities).toEqual(["issues"]);
    await partial.prisma.$disconnect();
  });

  test("a 404 repository is skipped without failing the commits capability", async () => {
    const missing = createSyncHarness({
      scenario: {
        failures: [
          { matches: (req) => req.operation === "ListCommits", times: 99, status: 404 },
        ],
      },
      maxAttempts: 1,
    });

    const result = await missing.engine.run({
      provider: "GITHUB",
      mode: "FULL_BACKFILL",
      trigger: "MANUAL",
    });

    // A deleted or transferred repository must not abort the capability.
    const commits = result.capabilities.find((outcome) => outcome.capability === "commits");
    expect(commits?.ok).toBe(true);
    expect(await missing.prisma.githubCommit.count()).toBe(0);
    await missing.prisma.$disconnect();
  });

  test("an empty repository (409) is skipped without failing the capability", async () => {
    // Real-account regression: two empty repositories stalled a whole backfill
    // before 409 was made terminal.
    const empty = createSyncHarness({
      scenario: {
        failures: [
          { matches: (req) => req.operation === "ListCommits", times: 99, status: 409 },
        ],
      },
      maxAttempts: 1,
    });

    const result = await empty.engine.run({
      provider: "GITHUB",
      mode: "FULL_BACKFILL",
      trigger: "MANUAL",
    });

    const commits = result.capabilities.find((outcome) => outcome.capability === "commits");
    expect(commits?.ok).toBe(true);
    expect(result.status).toBe("SUCCESS");
    await empty.prisma.$disconnect();
  });

  test("invalid credentials fail without retrying and set backoff", async () => {
    const unauthorized = createSyncHarness({
      scenario: { failures: [{ matches: () => true, times: 99, status: 401 }] },
      maxAttempts: 3,
    });

    const result = await unauthorized.engine.run({
      provider: "GITHUB",
      mode: "FULL_BACKFILL",
      trigger: "MANUAL",
    });
    expect(result.status).toBe("FAILED");

    // One request per capability - no retries on a credential failure.
    expect(unauthorized.mock.requests.length).toBeLessThanOrEqual(6);

    const integration = await unauthorized.prisma.integration.findUnique({
      where: { provider: "GITHUB" },
    });
    expect(integration?.consecutiveFailures).toBeGreaterThan(0);
    expect(integration?.backoffUntil).not.toBeNull();
    expect(integration?.lastErrorMessage).toContain("UNAUTHORIZED");
    // The failure message must not leak the token.
    expect(integration?.lastErrorMessage ?? "").not.toContain("ghp_");
    await unauthorized.prisma.$disconnect();
  });

  test("a transient 500 is retried and the capability recovers", async () => {
    const flaky = createSyncHarness({
      scenario: {
        failures: [
          { matches: (req) => req.operation === "Contributions", times: 1, status: 500 },
        ],
      },
      maxAttempts: 3,
    });

    const result = await flaky.engine.run({
      provider: "GITHUB",
      mode: "FULL_BACKFILL",
      trigger: "MANUAL",
    });
    expect(result.status).toBe("SUCCESS");
    expect(await flaky.prisma.githubContributionDay.count()).toBe(4);
    await flaky.prisma.$disconnect();
  });
});

describe("concurrent syncs", () => {
  test("only one run proceeds; the other is skipped with LOCK_HELD", async () => {
    // The advisory lock is the real mutex. Both runs are launched together.
    const [a, b] = await Promise.all([
      harness.engine.run({ provider: "GITHUB", mode: "FULL_BACKFILL", trigger: "MANUAL" }),
      harness.engine.run({ provider: "GITHUB", mode: "FULL_BACKFILL", trigger: "MANUAL" }),
    ]);

    const statuses = [a.status, b.status].sort();
    expect(statuses).toContain("SKIPPED");
    const skipped = [a, b].find((result) => result.status === "SKIPPED");
    expect(skipped?.skipReason).toBe("LOCK_HELD");

    // And exactly one of them did the work.
    const succeeded = [a, b].filter((result) => result.status === "SUCCESS");
    expect(succeeded.length).toBe(1);
  });

  test("the partial unique index permits only one RUNNING job per provider", async () => {
    await harness.prisma.syncJob.create({
      data: { provider: "GITHUB", mode: "INCREMENTAL", trigger: "MANUAL", status: "RUNNING" },
    });
    // try/catch rather than `expect().rejects`: a PrismaPromise is lazy and
    // bun's rejects matcher does not drive it to completion.
    let rejected = false;
    try {
      await harness.prisma.syncJob.create({
        data: { provider: "GITHUB", mode: "INCREMENTAL", trigger: "MANUAL", status: "RUNNING" },
      });
    } catch {
      rejected = true;
    }
    expect(rejected).toBe(true);
  });
});

describe("coverage and completeness bookkeeping", () => {
  test("a failed capability records a coverage gap once synced history exists", async () => {
    await fullSync();

    const failing = createSyncHarness({
      scenario: {
        failures: [
          { matches: (req) => req.operation === "Contributions", times: 99, status: 500 },
        ],
      },
      maxAttempts: 1,
    });
    await failing.engine.run({ provider: "GITHUB", mode: "INCREMENTAL", trigger: "MANUAL" });

    const gaps = await failing.prisma.coverageGap.findMany({
      where: { provider: "GITHUB", capability: "contributions", resolvedAt: null },
    });
    // The missing window must be visible, not implied to be zero activity.
    expect(gaps.length).toBeGreaterThan(0);
    expect(gaps[0]?.reason).toBe("SYNC_FAILED");
    await failing.prisma.$disconnect();
  });

  test("repeated failures produce one gap row, not one per attempt", async () => {
    await fullSync();
    for (let i = 0; i < 3; i += 1) {
      const failing = createSyncHarness({
        scenario: {
          failures: [
            { matches: (req) => req.operation === "Contributions", times: 99, status: 500 },
          ],
        },
        maxAttempts: 1,
      });
      await failing.engine.run({ provider: "GITHUB", mode: "INCREMENTAL", trigger: "MANUAL" });
      await failing.prisma.$disconnect();
    }
    const gaps = await harness.prisma.coverageGap.findMany({
      where: { provider: "GITHUB", capability: "contributions" },
    });
    expect(gaps.length).toBe(1);
  });

  test("contribution days store NULL for per-type counts, never 0", async () => {
    await fullSync();
    const day = await harness.prisma.githubContributionDay.findFirst({
      orderBy: { date: "asc" },
    });
    expect(day?.totalContributions).toBe(3);
    // GitHub does not break the calendar down per day; 0 would be a fabrication.
    expect(day?.commitContributions).toBeNull();
    expect(day?.pullRequestContributions).toBeNull();
    expect(day?.restrictedContributions).toBeNull();
  });

  test("window-level contribution totals are stored at YEAR granularity", async () => {
    await fullSync();
    const snapshots = await harness.prisma.metricSnapshot.findMany({
      where: { provider: "GITHUB", granularity: "YEAR" },
    });
    const byKey = new Map(snapshots.map((row) => [row.metricKey, Number(row.value)]));
    expect(byKey.get("github.contributions.calendar_total")).toBe(12);
    expect(byKey.get("github.contributions.commit_total")).toBe(9);
    expect(byKey.get("github.contributions.restricted_total")).toBe(4);
  });

  test("a genuine zero-contribution day is stored as 0, not omitted", async () => {
    await fullSync();
    const quiet = await harness.prisma.githubContributionDay.findUnique({
      where: { date: new Date("2026-12-06T00:00:00Z") },
    });
    // Distinguishing "synced, nothing happened" from "never synced" requires
    // the row to exist.
    expect(quiet).not.toBeNull();
    expect(quiet?.totalContributions).toBe(0);
  });
});

describe("contributions beyond owned repositories", () => {
  test("a repository the user does not own is discovered and resolved", async () => {
    await fullSync();
    // someorg/upstream-tool appears only in commitContributionsByRepository.
    const snapshot = await harness.prisma.metricSnapshot.findFirst({
      where: { metricKey: "github.contributions.repositories" },
    });
    const metadata = snapshot?.metadata as { repositories?: string[] };
    expect(metadata.repositories).toContain("someorg/upstream-tool");

    // The commits capability resolved it via REST rather than assuming the
    // owned-repository list was complete.
    expect(harness.mock.countOperations("GetRepository")).toBeGreaterThan(0);
  });
});

describe("private repository handling during sync", () => {
  test("private repositories ARE synced and flagged", async () => {
    await fullSync();
    const privateRepo = await harness.prisma.githubRepository.findUnique({
      where: { nameWithOwner: "octo-dev/acme-internal-billing" },
    });
    expect(privateRepo).not.toBeNull();
    expect(privateRepo?.isPrivate).toBe(true);
  });

  test("private pull requests are stored with isPrivateRepo set", async () => {
    await fullSync();
    const pr = await harness.prisma.githubPullRequest.findUnique({
      where: { externalId: "PR_priv1" },
    });
    expect(pr?.isPrivateRepo).toBe(true);
  });

  test("activity events from private repositories are marked private", async () => {
    await fullSync();
    const privateEvents = await harness.prisma.activityEvent.findMany({
      where: { isPrivate: true },
    });
    expect(privateEvents.length).toBeGreaterThan(0);
  });
});

describe("skip conditions", () => {
  test("a disabled integration is skipped on a scheduled run but not a manual one", async () => {
    await harness.prisma.integration.update({
      where: { provider: "GITHUB" },
      data: { enabled: false },
    });

    const scheduled = await harness.engine.run({
      provider: "GITHUB",
      mode: "INCREMENTAL",
      trigger: "SCHEDULED",
    });
    expect(scheduled.status).toBe("SKIPPED");
    expect(scheduled.skipReason).toBe("DISABLED");

    // A human asking explicitly is an override, not a mistake.
    const manual = await harness.engine.run({
      provider: "GITHUB",
      mode: "INCREMENTAL",
      trigger: "MANUAL",
    });
    expect(manual.status).toBe("SUCCESS");
  });

  test("a scheduled run inside the backoff window is skipped", async () => {
    await harness.prisma.integration.update({
      where: { provider: "GITHUB" },
      data: { backoffUntil: new Date(Date.now() + 600_000), consecutiveFailures: 3 },
    });
    const result = await harness.engine.run({
      provider: "GITHUB",
      mode: "INCREMENTAL",
      trigger: "SCHEDULED",
    });
    expect(result.status).toBe("SKIPPED");
    expect(result.skipReason).toBe("IN_BACKOFF");
  });

  test("a skip with a pre-minted job id still records a job row", async () => {
    await harness.prisma.integration.update({
      where: { provider: "GITHUB" },
      data: { enabled: false },
    });
    const jobId = crypto.randomUUID();
    const result = await harness.engine.run({
      provider: "GITHUB",
      mode: "INCREMENTAL",
      trigger: "SCHEDULED",
      jobId,
    });
    expect(result.syncJobId).toBe(jobId);
    // POST /sync hands out ids before the run starts, so every id must resolve.
    const job = await harness.prisma.syncJob.findUnique({ where: { id: jobId } });
    expect(job?.status).toBe("SKIPPED");
    expect(job?.errorKind).toBe("DISABLED");
  });
});

describe("selective capability sync", () => {
  test("only the requested capability runs", async () => {
    const result = await harness.engine.run({
      provider: "GITHUB",
      mode: "FULL_BACKFILL",
      trigger: "MANUAL",
      capabilities: ["repositories"],
    });
    expect(result.capabilities.map((outcome) => outcome.capability)).toEqual(["repositories"]);
    expect(await harness.prisma.githubRepository.count()).toBeGreaterThan(0);
    expect(await harness.prisma.githubContributionDay.count()).toBe(0);
  });
});

describe("login is used for attribution", () => {
  test("commits are requested with the configured author filter", async () => {
    const fresh = createSyncHarness();
    await fresh.engine.run({ provider: "GITHUB", mode: "FULL_BACKFILL", trigger: "MANUAL" });
    const commitRequests = fresh.mock.requests.filter(
      (request) => request.operation === "ListCommits",
    );
    expect(commitRequests.length).toBeGreaterThan(0);
    for (const request of commitRequests) {
      // Server-side attribution: GitHub decides which commits are ours.
      expect(new URL(request.url).searchParams.get("author")).toBe(TEST_LOGIN);
    }
    await fresh.prisma.$disconnect();
  });
});
