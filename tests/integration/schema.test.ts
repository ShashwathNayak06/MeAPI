/**
 * Schema and migration verification as a test (requirement 9).
 *
 * `prisma migrate deploy` exiting 0 is not evidence the schema is right, so
 * these assertions read the live Postgres catalog and then try to violate the
 * constraints. Every write happens inside a transaction that is rolled back, so
 * the suite leaves no rows behind.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHarness, type Harness } from "../helpers/app.ts";

let harness: Harness;

beforeAll(() => {
  harness = createHarness();
});

afterAll(async () => {
  await harness.prisma.$disconnect();
});

const EXPECTED_TABLES = [
  "activity_events",
  "api_keys",
  "coding_breakdowns",
  "coding_day_summaries",
  "contest_participations",
  "contests",
  "coverage_gaps",
  "daily_metrics",
  "github_commits",
  "github_contribution_days",
  "github_issues",
  "github_pull_requests",
  "github_repositories",
  "github_repository_languages",
  "integrations",
  "metric_snapshots",
  "problem_submissions",
  "problem_tags",
  "problems",
  "profiles",
  "provider_coverage",
  "sync_jobs",
  "sync_logs",
  "tags",
] as const;

const ROLLBACK = "__rollback__";

/** Runs `body` in a transaction that is always rolled back. */
async function inRolledBackTransaction(
  body: (tx: Parameters<Parameters<Harness["prisma"]["$transaction"]>[0]>[0]) => Promise<void>,
): Promise<void> {
  try {
    await harness.prisma.$transaction(async (tx) => {
      await body(tx);
      throw new Error(ROLLBACK);
    });
  } catch (error) {
    if (!(error instanceof Error) || error.message !== ROLLBACK) throw error;
  }
}

describe("migration applied to a real PostgreSQL", () => {
  test("every expected table exists", async () => {
    const rows = await harness.prisma.$queryRaw<Array<{ table_name: string }>>`
      SELECT table_name FROM information_schema.tables
      WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
    `;
    const names = new Set(rows.map((row) => row.table_name));
    for (const expected of EXPECTED_TABLES) {
      expect(names.has(expected)).toBe(true);
    }
  });

  test("the migration ledger shows a finished, non-rolled-back migration", async () => {
    const rows = await harness.prisma.$queryRaw<
      Array<{ migration_name: string; finished_at: Date | null; rolled_back_at: Date | null }>
    >`SELECT migration_name, finished_at, rolled_back_at FROM "_prisma_migrations"`;
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(row.finished_at).not.toBeNull();
      expect(row.rolled_back_at).toBeNull();
    }
  });

  test("all timestamp columns are timestamptz, never naive", async () => {
    // A `timestamp without time zone` column silently discards the offset,
    // which is precisely the failure requirement 1 forbids.
    const naive = await harness.prisma.$queryRaw<
      Array<{ table_name: string; column_name: string }>
    >`
      SELECT table_name, column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND data_type = 'timestamp without time zone'
    `;
    expect(naive).toEqual([]);
  });

  test("local date columns are DATE, not timestamp", async () => {
    const rows = await harness.prisma.$queryRaw<Array<{ data_type: string }>>`
      SELECT data_type FROM information_schema.columns
      WHERE table_schema = 'public' AND column_name IN ('local_date', 'date')
    `;
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) expect(row.data_type).toBe("date");
  });
});

describe("hand-written constraints exist", () => {
  test("the partial unique index exists and is actually partial", async () => {
    const rows = await harness.prisma.$queryRaw<Array<{ indexdef: string }>>`
      SELECT indexdef FROM pg_indexes
      WHERE indexname = 'sync_jobs_one_running_per_provider'
    `;
    expect(rows.length).toBe(1);
    const definition = rows[0]?.indexdef ?? "";
    expect(definition).toContain("UNIQUE");
    // Without the predicate the index would forbid a second COMPLETED job.
    expect(definition.toLowerCase()).toContain("where");
    expect(definition).toContain("RUNNING");
  });

  test("the documented CHECK constraints exist", async () => {
    const rows = await harness.prisma.$queryRaw<Array<{ conname: string }>>`
      SELECT conname FROM pg_constraint WHERE contype = 'c'
    `;
    const names = new Set(rows.map((row) => row.conname));
    for (const expected of [
      "profiles_singleton",
      "coverage_gaps_range_valid",
      "provider_coverage_range_valid",
    ]) {
      expect(names.has(expected)).toBe(true);
    }
  });
});

describe("constraints actually enforce", () => {
  test("profiles rejects a second row", async () => {
    await inRolledBackTransaction(async (tx) => {
      await tx.$executeRaw`
        INSERT INTO profiles (id, display_name, timezone, created_at, updated_at)
        VALUES (1, 'test', 'Asia/Kolkata', now(), now())
        ON CONFLICT (id) DO NOTHING
      `;
      let rejected = false;
      try {
        await tx.$executeRaw`
          INSERT INTO profiles (id, display_name, timezone, created_at, updated_at)
          VALUES (2, 'imposter', 'UTC', now(), now())
        `;
      } catch {
        rejected = true;
      }
      expect(rejected).toBe(true);
    });
  });

  test("only one RUNNING sync job is allowed per provider", async () => {
    await inRolledBackTransaction(async (tx) => {
      await tx.$executeRaw`
        INSERT INTO sync_jobs (id, provider, mode, trigger, status, created_at)
        VALUES ('t-run-1', 'GITHUB', 'INCREMENTAL', 'MANUAL', 'RUNNING', now())
      `;
      let rejected = false;
      try {
        await tx.$executeRaw`
          INSERT INTO sync_jobs (id, provider, mode, trigger, status, created_at)
          VALUES ('t-run-2', 'GITHUB', 'INCREMENTAL', 'MANUAL', 'RUNNING', now())
        `;
      } catch {
        rejected = true;
      }
      expect(rejected).toBe(true);
    });
  });

  test("a RUNNING job is still allowed for a different provider", async () => {
    await inRolledBackTransaction(async (tx) => {
      await tx.$executeRaw`
        INSERT INTO sync_jobs (id, provider, mode, trigger, status, created_at)
        VALUES ('t-run-3', 'GITHUB', 'INCREMENTAL', 'MANUAL', 'RUNNING', now())
      `;
      // Must not throw: providers sync independently.
      await tx.$executeRaw`
        INSERT INTO sync_jobs (id, provider, mode, trigger, status, created_at)
        VALUES ('t-run-4', 'CODEFORCES', 'INCREMENTAL', 'MANUAL', 'RUNNING', now())
      `;
    });
  });

  test("multiple finished jobs are allowed for the same provider", async () => {
    await inRolledBackTransaction(async (tx) => {
      await tx.$executeRaw`
        INSERT INTO sync_jobs (id, provider, mode, trigger, status, created_at)
        VALUES ('t-done-1', 'GITHUB', 'INCREMENTAL', 'SCHEDULED', 'SUCCESS', now())
      `;
      await tx.$executeRaw`
        INSERT INTO sync_jobs (id, provider, mode, trigger, status, created_at)
        VALUES ('t-done-2', 'GITHUB', 'INCREMENTAL', 'SCHEDULED', 'SUCCESS', now())
      `;
    });
  });

  test("a coverage gap ending before it starts is rejected", async () => {
    await inRolledBackTransaction(async (tx) => {
      let rejected = false;
      try {
        await tx.$executeRaw`
          INSERT INTO coverage_gaps
            (id, provider, capability, start_date, end_date, reason, detected_at)
          VALUES ('t-gap', 'GITHUB', 'commits', '2026-03-10', '2026-03-01',
                  'SYNC_FAILED', now())
        `;
      } catch {
        rejected = true;
      }
      expect(rejected).toBe(true);
    });
  });

  test("idempotency: a duplicate natural key is rejected, not silently doubled", async () => {
    // The property every sync depends on (decision D2). Verified here on
    // daily_metrics, whose natural key is (provider, date, metric_key).
    await inRolledBackTransaction(async (tx) => {
      await tx.$executeRaw`
        INSERT INTO daily_metrics (id, provider, date, metric_key, value, unit, computed_at)
        VALUES ('t-dm-1', 'GITHUB', '2026-12-08', 'github.commits.count', 3, 'count', now())
      `;
      let rejected = false;
      try {
        await tx.$executeRaw`
          INSERT INTO daily_metrics (id, provider, date, metric_key, value, unit, computed_at)
          VALUES ('t-dm-2', 'GITHUB', '2026-12-08', 'github.commits.count', 9, 'count', now())
        `;
      } catch {
        rejected = true;
      }
      expect(rejected).toBe(true);
    });
  });
});
