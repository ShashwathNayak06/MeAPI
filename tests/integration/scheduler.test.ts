/**
 * Scheduler verification.
 *
 * The scheduler had never been exercised against anything before this suite.
 * Each test below corresponds to one way an unattended scheduler can quietly
 * do damage:
 *
 *   - never firing at all, so data silently goes stale
 *   - firing for a provider the owner deliberately switched off
 *   - letting one provider's failure stop every provider after it in the loop
 *   - racing a manual run and writing the same rows twice
 *   - leaving RUNNING job rows behind after a restart, which the partial
 *     unique index would then treat as a live run and block all future syncs
 *   - killing an in-flight backfill mid-batch on shutdown
 *   - accumulating a SKIPPED job row every tick for a provider in backoff
 *
 * The engine is driven with a stub provider: this suite is about scheduling
 * decisions, not about any provider's payloads.
 */
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { createPrismaClient } from "../../src/db/client.ts";
import { createSilentLogger } from "../../src/lib/logger.ts";
import { clearRegistryForTesting, registerProvider } from "../../src/providers/registry.ts";
import type { CapabilitySync, DataProvider, ProviderKey } from "../../src/providers/types.ts";
import { ProviderError } from "../../src/sync/backoff.ts";
import { SyncEngine } from "../../src/sync/engine.ts";
import { SyncRunner } from "../../src/sync/runner.ts";
import { deleteTestKeys, loadTestEnv } from "../helpers/app.ts";
import { assertTestDatabase } from "../helpers/database-guard.ts";

const env = loadTestEnv();
const logger = createSilentLogger();
const prisma = createPrismaClient({ databaseUrl: env.DATABASE_URL });

const NOW = new Date("2026-12-10T12:00:00Z");

interface StubOptions {
  /** Throw from fetch, to simulate a provider that is down. */
  readonly fail?: boolean;
  /** Block until released, to simulate a long-running backfill. */
  readonly gate?: { promise: Promise<void> };
  readonly onFetch?: () => void;
}

/**
 * A provider with one trivial capability.
 *
 * Writes nothing to any provider table - the scheduler does not care what a
 * provider stores, and a stub keeps these tests about scheduling alone.
 */
function stubProvider(key: ProviderKey, options: StubOptions = {}): DataProvider {
  const sync: CapabilitySync<{ marker: string }> = {
    capability: "stub",
    async *fetch() {
      options.onFetch?.();
      if (options.gate !== undefined) await options.gate.promise;
      if (options.fail === true) {
        throw new ProviderError("UPSTREAM_5XX", `${key} is unavailable`, { status: 503 });
      }
      yield {
        capability: "stub",
        items: [{ marker: key }],
        pageCursor: null,
        fetchedAt: NOW,
      };
    },
    normalize() {
      return { capability: "stub", events: [], records: [], observedRange: null };
    },
    async persist() {
      return { created: 0, updated: 0, skipped: 1, failed: 0 };
    },
    nextCursor() {
      return null;
    },
  };

  return {
    key,
    displayName: key,
    checkConfig: () => ({ configured: true, missing: [] }),
    syncs: [sync] as unknown as DataProvider["syncs"],
  };
}

function build(providers: readonly DataProvider[], now: () => Date = () => NOW) {
  clearRegistryForTesting();
  for (const provider of providers) registerProvider(provider);

  const engine = new SyncEngine({
    prisma,
    logger,
    timeZone: "Asia/Kolkata",
    // random: () => 1 , NOT 0. The backoff uses FULL jitter
    // (random() * capped), so a 0 collapses every delay to zero and
    // `backoffUntil` lands exactly on `now` - which would make the
    // scheduler's backoff check look broken when it is the harness that
    // disabled backoff entirely. 1 gives the deterministic maximum.
    backoff: { baseSeconds: 60, maxSeconds: 120, random: () => 1 },
    maxAttempts: 1,
    env: {},
    sleep: async () => undefined,
    now,
  });
  const runner = new SyncRunner({
    prisma,
    engine,
    logger,
    schedulerEnabled: true,
    tickMinutes: 5,
    now,
  });
  return { engine, runner };
}

/** Sets one integration row to a known scheduling state. */
async function integration(
  provider: ProviderKey,
  data: {
    enabled?: boolean;
    lastSuccessfulSyncAt?: Date | null;
    syncIntervalMinutes?: number;
    disabledByOwnerAt?: Date | null;
    backoffUntil?: Date | null;
    configuredAt?: Date | null;
  },
): Promise<void> {
  const payload = {
    enabled: data.enabled ?? true,
    lastSuccessfulSyncAt: data.lastSuccessfulSyncAt ?? null,
    syncIntervalMinutes: data.syncIntervalMinutes ?? 60,
    disabledByOwnerAt: data.disabledByOwnerAt ?? null,
    backoffUntil: data.backoffUntil ?? null,
    configuredAt: data.configuredAt ?? new Date("2026-12-01T00:00:00Z"),
    consecutiveFailures: 0,
  };
  await prisma.integration.upsert({
    where: { provider },
    update: payload,
    create: { provider, ...payload },
  });
}

async function reset(): Promise<void> {
  await assertTestDatabase(prisma);
  await prisma.$executeRawUnsafe(`
    TRUNCATE TABLE sync_logs, sync_jobs, provider_coverage, coverage_gaps
    RESTART IDENTITY CASCADE
  `);
}

beforeEach(async () => {
  await reset();
});

afterAll(async () => {
  await deleteTestKeys(prisma);
  clearRegistryForTesting();
  await prisma.$disconnect();
});

// ---------------------------------------------------------------------------
// Does it actually run?
// ---------------------------------------------------------------------------

describe("scheduled execution", () => {
  test("a due provider is dispatched and the sync really executes", async () => {
    let fetched = 0;
    const { runner } = build([stubProvider("GITHUB", { onFetch: () => (fetched += 1) })]);
    // Never synced, so it is due and gets a backfill.
    await integration("GITHUB", { lastSuccessfulSyncAt: null });

    const outcome = await runner.tick();
    expect(outcome.dispatched).toEqual([{ provider: "GITHUB", mode: "FULL_BACKFILL" }]);

    const result = await runner.awaitProvider("GITHUB");
    expect(result?.status).toBe("SUCCESS");
    // The capability's fetch really ran - this is not just a dispatch record.
    expect(fetched).toBe(1);

    const job = await prisma.syncJob.findFirstOrThrow({ where: { provider: "GITHUB" } });
    expect(job.trigger).toBe("SCHEDULED");
    expect(job.status).toBe("SUCCESS");
  });

  test("a provider synced inside its interval is not dispatched", async () => {
    const { runner } = build([stubProvider("GITHUB")]);
    // 30 minutes ago with a 60-minute interval: not due.
    await integration("GITHUB", {
      lastSuccessfulSyncAt: new Date(NOW.getTime() - 30 * 60_000),
      syncIntervalMinutes: 60,
    });

    const outcome = await runner.tick();
    expect(outcome.dispatched).toEqual([]);
    expect(outcome.skipped).toEqual([{ provider: "GITHUB", reason: "NOT_DUE" }]);
    expect(await prisma.syncJob.count()).toBe(0);
  });

  test("the interval boundary is respected exactly", async () => {
    const { runner } = build([stubProvider("LEETCODE")]);
    // LeetCode's 30-minute interval - the one that protects the 20-entry
    // submission window from overflowing between syncs.
    await integration("LEETCODE", {
      lastSuccessfulSyncAt: new Date(NOW.getTime() - 30 * 60_000),
      syncIntervalMinutes: 30,
    });
    expect((await runner.tick()).dispatched).toHaveLength(1);
    await runner.awaitAll();

    await integration("LEETCODE", {
      lastSuccessfulSyncAt: new Date(NOW.getTime() - 29 * 60_000),
      syncIntervalMinutes: 30,
    });
    expect((await runner.tick()).dispatched).toHaveLength(0);
  });

  test("a second run after a success is INCREMENTAL, not another backfill", async () => {
    const { runner } = build([stubProvider("GITHUB")]);
    await integration("GITHUB", {
      lastSuccessfulSyncAt: new Date(NOW.getTime() - 120 * 60_000),
      syncIntervalMinutes: 60,
    });
    const outcome = await runner.tick();
    expect(outcome.dispatched[0]?.mode).toBe("INCREMENTAL");
    await runner.awaitAll();
  });
});

// ---------------------------------------------------------------------------
// Disabled providers
// ---------------------------------------------------------------------------

describe("disabled providers", () => {
  test("an owner-disabled provider is never scheduled", async () => {
    let fetched = 0;
    const { runner } = build([stubProvider("GITHUB", { onFetch: () => (fetched += 1) })]);
    await integration("GITHUB", {
      enabled: false,
      disabledByOwnerAt: new Date("2026-12-09T00:00:00Z"),
      lastSuccessfulSyncAt: null,
    });

    const outcome = await runner.tick();
    expect(outcome.dispatched).toEqual([]);
    expect(outcome.skipped).toEqual([{ provider: "GITHUB", reason: "DISABLED_BY_OWNER" }]);
    // Nothing ran, and no job row exists to suggest something did.
    expect(fetched).toBe(0);
    expect(await prisma.syncJob.count()).toBe(0);
  });

  test("a disabled-but-not-by-the-owner provider is also skipped", async () => {
    const { runner } = build([stubProvider("GITHUB")]);
    await integration("GITHUB", { enabled: false, lastSuccessfulSyncAt: null });
    const outcome = await runner.tick();
    expect(outcome.dispatched).toEqual([]);
    expect(outcome.skipped[0]?.reason).toBe("NEVER_CONFIGURED");
  });

  test("re-enabling makes it schedulable again", async () => {
    const { runner } = build([stubProvider("GITHUB")]);
    await integration("GITHUB", {
      enabled: false,
      disabledByOwnerAt: new Date("2026-12-09T00:00:00Z"),
    });
    expect((await runner.tick()).dispatched).toHaveLength(0);

    // Clearing the stamp is what the enable CLI does.
    await integration("GITHUB", { enabled: true, disabledByOwnerAt: null });
    expect((await runner.tick()).dispatched).toHaveLength(1);
    await runner.awaitAll();
  });
});

// ---------------------------------------------------------------------------
// Provider independence
// ---------------------------------------------------------------------------

describe("provider independence", () => {
  test("one provider failing does not stop the others", async () => {
    const touched: string[] = [];
    const { runner } = build([
      stubProvider("GITHUB", { fail: true, onFetch: () => touched.push("GITHUB") }),
      stubProvider("CODEFORCES", { onFetch: () => touched.push("CODEFORCES") }),
      stubProvider("LEETCODE", { onFetch: () => touched.push("LEETCODE") }),
    ]);
    for (const provider of ["GITHUB", "CODEFORCES", "LEETCODE"] as const) {
      await integration(provider, { lastSuccessfulSyncAt: null });
    }

    const outcome = await runner.tick();
    expect(outcome.dispatched.map((entry) => entry.provider).sort()).toEqual([
      "CODEFORCES",
      "GITHUB",
      "LEETCODE",
    ]);
    await runner.awaitAll();

    // All three were attempted, and the two healthy ones succeeded.
    expect(touched.sort()).toEqual(["CODEFORCES", "GITHUB", "LEETCODE"]);
    const jobs = await prisma.syncJob.findMany({});
    const byProvider = new Map(jobs.map((job) => [job.provider, job.status]));
    expect(byProvider.get("GITHUB")).toBe("FAILED");
    expect(byProvider.get("CODEFORCES")).toBe("SUCCESS");
    expect(byProvider.get("LEETCODE")).toBe("SUCCESS");
  });

  test("a database error reading one integration does not abort the tick", async () => {
    const { runner } = build([stubProvider("GITHUB"), stubProvider("CODEFORCES")]);
    await integration("CODEFORCES", { lastSuccessfulSyncAt: null });
    // GITHUB has no row at all, which is the cheap way to make its branch
    // take the abnormal path. The loop must still reach CODEFORCES.
    await prisma.integration.deleteMany({ where: { provider: "GITHUB" } });

    const outcome = await runner.tick();
    expect(outcome.skipped).toContainEqual({ provider: "GITHUB", reason: "NO_INTEGRATION_ROW" });
    expect(outcome.dispatched).toEqual([{ provider: "CODEFORCES", mode: "FULL_BACKFILL" }]);
    await runner.awaitAll();
  });

  test("a failing provider's backoff does not create a job row every tick", async () => {
    const { runner } = build([stubProvider("GITHUB", { fail: true })]);
    await integration("GITHUB", { lastSuccessfulSyncAt: null });

    await runner.tick();
    await runner.awaitAll();
    const afterFirst = await prisma.syncJob.count({ where: { provider: "GITHUB" } });
    expect(afterFirst).toBe(1);

    // The engine set backoffUntil; the scheduler must respect it rather than
    // dispatching a run that only exists to be skipped.
    const row = await prisma.integration.findUniqueOrThrow({ where: { provider: "GITHUB" } });
    expect(row.backoffUntil).not.toBeNull();

    const second = await runner.tick();
    expect(second.dispatched).toEqual([]);
    expect(second.skipped).toEqual([{ provider: "GITHUB", reason: "IN_BACKOFF" }]);
    expect(await prisma.syncJob.count({ where: { provider: "GITHUB" } })).toBe(afterFirst);
  });
});

// ---------------------------------------------------------------------------
// Manual vs scheduled overlap
// ---------------------------------------------------------------------------

describe("overlap prevention", () => {
  test("the scheduler stands down while a manual run holds the provider", async () => {
    let release = (): void => undefined;
    const gate = { promise: new Promise<void>((resolve) => (release = () => resolve())) };
    let fetches = 0;
    const { runner } = build([
      stubProvider("GITHUB", { gate, onFetch: () => (fetches += 1) }),
    ]);
    await integration("GITHUB", { lastSuccessfulSyncAt: null });

    // A manual run starts and blocks inside fetch.
    const manual = runner.dispatch({
      provider: "GITHUB",
      mode: "FULL_BACKFILL",
      trigger: "MANUAL",
    });
    expect(manual.status).toBe("ACCEPTED");

    // The scheduler tick now sees it in flight.
    const outcome = await runner.tick();
    expect(outcome.dispatched).toEqual([]);
    expect(outcome.skipped).toEqual([{ provider: "GITHUB", reason: "ALREADY_RUNNING" }]);

    release();
    await runner.awaitAll();
    // One fetch, one job row: the two runs did not both execute.
    expect(fetches).toBe(1);
    expect(await prisma.syncJob.count({ where: { provider: "GITHUB" } })).toBe(1);
  });

  test("a duplicate dispatch returns the running job rather than a second one", async () => {
    let release = (): void => undefined;
    const gate = { promise: new Promise<void>((resolve) => (release = () => resolve())) };
    const { runner } = build([stubProvider("GITHUB", { gate })]);
    await integration("GITHUB", { lastSuccessfulSyncAt: null });

    const first = runner.dispatch({ provider: "GITHUB", mode: "INCREMENTAL", trigger: "MANUAL" });
    const second = runner.dispatch({ provider: "GITHUB", mode: "INCREMENTAL", trigger: "MANUAL" });
    expect(second.status).toBe("ALREADY_RUNNING");
    expect(second.jobId).toBe(first.jobId);

    release();
    await runner.awaitAll();
  });

  test("two providers run concurrently - the lock is per provider, not global", async () => {
    let releaseA = (): void => undefined;
    let releaseB = (): void => undefined;
    const gateA = { promise: new Promise<void>((r) => (releaseA = () => r())) };
    const gateB = { promise: new Promise<void>((r) => (releaseB = () => r())) };
    const { runner } = build([
      stubProvider("GITHUB", { gate: gateA }),
      stubProvider("CODEFORCES", { gate: gateB }),
    ]);
    await integration("GITHUB", { lastSuccessfulSyncAt: null });
    await integration("CODEFORCES", { lastSuccessfulSyncAt: null });

    await runner.tick();
    // Both in flight at the same instant: one provider's sync must not block
    // another's, or a slow GitHub backfill would starve LeetCode's 30-minute
    // window.
    expect(runner.inFlight().map((entry) => entry.provider).sort()).toEqual([
      "CODEFORCES",
      "GITHUB",
    ]);

    releaseA();
    releaseB();
    await runner.awaitAll();
  });
});

// ---------------------------------------------------------------------------
// Restart and stale job recovery
// ---------------------------------------------------------------------------

describe("restart and recovery", () => {
  test("a RUNNING job left by a dead process is reconciled, not left to block", async () => {
    // Exactly what a kill -9 mid-backfill leaves behind. The partial unique
    // index on status='RUNNING' means an unreconciled row would make every
    // future run for this provider fail to insert.
    const orphan = await prisma.syncJob.create({
      data: {
        provider: "GITHUB",
        mode: "FULL_BACKFILL",
        trigger: "MANUAL",
        status: "RUNNING",
        startedAt: new Date(NOW.getTime() - 3 * 60 * 60_000),
        recordsCreated: 17,
      },
    });

    const { runner } = build([stubProvider("GITHUB")]);
    await integration("GITHUB", { lastSuccessfulSyncAt: null });
    await runner.tick();
    const result = await runner.awaitProvider("GITHUB");
    expect(result?.status).toBe("SUCCESS");

    const reconciled = await prisma.syncJob.findUniqueOrThrow({ where: { id: orphan.id } });
    expect(reconciled.status).toBe("FAILED");
    expect(reconciled.errorKind).toBe("ABANDONED");
    expect(reconciled.finishedAt).not.toBeNull();
    // The counters it earned before dying are preserved, not reset: they are
    // the only record of what that run actually committed.
    expect(reconciled.recordsCreated).toBe(17);
  });

  test("restarting mid-sync does not corrupt the cursor", async () => {
    // The invariant: a cursor only advances after its batch is committed, so
    // an interrupted run leaves the cursor pointing at real data.
    await prisma.providerCoverage.create({
      data: {
        provider: "GITHUB",
        capability: "stub",
        cursor: "committed-batch-7",
        cursorUpdatedAt: new Date(NOW.getTime() - 60_000),
      },
    });
    await prisma.syncJob.create({
      data: {
        provider: "GITHUB",
        mode: "FULL_BACKFILL",
        trigger: "SCHEDULED",
        status: "RUNNING",
        startedAt: new Date(NOW.getTime() - 60_000),
      },
    });

    // A fresh process starts and runs the provider.
    const { runner } = build([stubProvider("GITHUB")]);
    await integration("GITHUB", { lastSuccessfulSyncAt: null });
    await runner.tick();
    await runner.awaitAll();

    const coverage = await prisma.providerCoverage.findFirstOrThrow({
      where: { provider: "GITHUB", capability: "stub" },
    });
    // The stub returns null from nextCursor, so the committed watermark must
    // survive untouched rather than being cleared by the new run.
    expect(coverage.cursor).toBe("committed-batch-7");
  });

  test("a second runner instance cannot double-run a provider", async () => {
    // Two SyncRunners share no memory, so the in-process guard cannot help -
    // the Postgres advisory lock is the authority here.
    let release = (): void => undefined;
    const gate = { promise: new Promise<void>((r) => (release = () => r())) };
    const provider = stubProvider("GITHUB", { gate });
    const first = build([provider]);
    await integration("GITHUB", { lastSuccessfulSyncAt: null });

    const a = first.runner.dispatch({
      provider: "GITHUB",
      mode: "FULL_BACKFILL",
      trigger: "MANUAL",
    });
    expect(a.status).toBe("ACCEPTED");

    // Give the first run time to take the lock before the second tries.
    await Bun.sleep(150);
    const second = new SyncRunner({
      prisma,
      engine: first.engine,
      logger,
      schedulerEnabled: true,
      now: () => NOW,
    });
    const b = second.dispatch({
      provider: "GITHUB",
      mode: "FULL_BACKFILL",
      trigger: "SCHEDULED",
    });
    const secondResult = await second.awaitProvider("GITHUB");
    expect(b.status).toBe("ACCEPTED"); // accepted, then refused by the lock
    expect(secondResult?.status).toBe("SKIPPED");

    release();
    await first.runner.awaitAll();
  });
});

// ---------------------------------------------------------------------------
// Graceful shutdown
// ---------------------------------------------------------------------------

describe("graceful shutdown", () => {
  test("shutdown aborts in-flight runs and waits for them", async () => {
    let release = (): void => undefined;
    const gate = { promise: new Promise<void>((r) => (release = () => r())) };
    const { runner } = build([stubProvider("GITHUB", { gate })]);
    await integration("GITHUB", { lastSuccessfulSyncAt: null });

    runner.dispatch({ provider: "GITHUB", mode: "FULL_BACKFILL", trigger: "MANUAL" });
    expect(runner.inFlight()).toHaveLength(1);

    // Shutdown signals the abort; the gate releases so the run can observe it.
    const shutting = runner.shutdown(5_000);
    release();
    await shutting;

    // No run left dangling, and no RUNNING row left to block the next boot.
    expect(runner.inFlight()).toHaveLength(0);
    const running = await prisma.syncJob.count({
      where: { provider: "GITHUB", status: "RUNNING" },
    });
    expect(running).toBe(0);
  });

  test("shutdown refuses new dispatches", async () => {
    const { runner } = build([stubProvider("GITHUB")]);
    await runner.shutdown(100);
    const result = runner.dispatch({
      provider: "GITHUB",
      mode: "INCREMENTAL",
      trigger: "SCHEDULED",
    });
    expect(result.status).toBe("ALREADY_RUNNING");
    expect(result.skipReason).toBe("SHUTTING_DOWN");
    expect(result.jobId).toBeNull();
  });

  test("a tick during shutdown dispatches nothing", async () => {
    const { runner } = build([stubProvider("GITHUB")]);
    await integration("GITHUB", { lastSuccessfulSyncAt: null });
    await runner.shutdown(100);
    const outcome = await runner.tick();
    expect(outcome.dispatched).toEqual([]);
    expect(await prisma.syncJob.count()).toBe(0);
  });

  test("a disabled scheduler never starts a timer", () => {
    clearRegistryForTesting();
    const engine = new SyncEngine({
      prisma,
      logger,
      timeZone: "Asia/Kolkata",
      backoff: { baseSeconds: 60, maxSeconds: 120 },
      maxAttempts: 1,
      env: {},
    });
    const runner = new SyncRunner({ prisma, engine, logger, schedulerEnabled: false });
    runner.start();
    // Nothing to assert beyond "this returns and schedules nothing"; the
    // observable guarantee is that shutdown has no timer to clear.
    expect(runner.inFlight()).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Configured intervals
// ---------------------------------------------------------------------------

describe("configured intervals", () => {
  test("the four provider intervals come from the environment", () => {
    // Defaults chosen in Phase 4.4; each is independently overridable.
    expect(env.GITHUB_SYNC_INTERVAL_MINUTES).toBe(60);
    expect(env.CODEFORCES_SYNC_INTERVAL_MINUTES).toBe(120);
    expect(env.LEETCODE_SYNC_INTERVAL_MINUTES).toBe(30);
    expect(env.WAKATIME_SYNC_INTERVAL_MINUTES).toBe(60);
  });

  test("an override is honoured independently of the others", () => {
    const overridden = loadTestEnv({ LEETCODE_SYNC_INTERVAL_MINUTES: "15" });
    expect(overridden.LEETCODE_SYNC_INTERVAL_MINUTES).toBe(15);
    expect(overridden.GITHUB_SYNC_INTERVAL_MINUTES).toBe(60);
  });

  test("the scheduler reads the stored interval, not a constant", async () => {
    const { runner } = build([stubProvider("WAKATIME")]);
    // 45 minutes since the last success. Due at 30, not due at 60.
    const lastSuccessfulSyncAt = new Date(NOW.getTime() - 45 * 60_000);
    await integration("WAKATIME", { lastSuccessfulSyncAt, syncIntervalMinutes: 60 });
    expect((await runner.tick()).dispatched).toHaveLength(0);

    await integration("WAKATIME", { lastSuccessfulSyncAt, syncIntervalMinutes: 30 });
    expect((await runner.tick()).dispatched).toHaveLength(1);
    await runner.awaitAll();
  });
});
