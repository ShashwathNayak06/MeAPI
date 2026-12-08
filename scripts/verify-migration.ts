/**
 * Migration verification (requirement 9).
 *
 * `prisma migrate deploy` exiting 0 proves a process ended, not that the schema
 * is correct - and during Phase 1 we hit a toolchain where a broken schema
 * still exited 0. So this asserts against the live catalog instead:
 *
 *   1. every expected table exists
 *   2. the partial unique index exists WITH its predicate
 *   3. the hand-written CHECK constraints exist
 *   4. no timestamp column is `timestamp without time zone` (requirement 1)
 *   5. the constraints actually REJECT bad writes, tested inside a transaction
 *      that is always rolled back
 *   6. every recorded migration finished and none was rolled back
 *
 * Run with: bun run db:verify
 */
import { parseEnv } from "../src/config/env.ts";
import { createPrismaClient } from "../src/db/client.ts";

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

const EXPECTED_CHECKS = [
  "profiles_singleton",
  "coverage_gaps_range_valid",
  "provider_coverage_range_valid",
] as const;

const env = parseEnv(process.env);
const prisma = createPrismaClient({ databaseUrl: env.DATABASE_URL });

const failures: string[] = [];
const passes: string[] = [];

function check(condition: boolean, description: string, detail?: string): void {
  if (condition) {
    passes.push(description);
  } else {
    failures.push(detail === undefined ? description : `${description} - ${detail}`);
  }
}

try {
  // 1. Tables
  const tables = await prisma.$queryRaw<Array<{ table_name: string }>>`
    SELECT table_name FROM information_schema.tables
    WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
  `;
  const tableNames = new Set(tables.map((row) => row.table_name));
  for (const expected of EXPECTED_TABLES) {
    check(tableNames.has(expected), `table ${expected} exists`);
  }

  // 2. Partial unique index, including its predicate. An index without the
  //    WHERE clause would wrongly forbid a second completed job per provider.
  const indexes = await prisma.$queryRaw<Array<{ indexdef: string }>>`
    SELECT indexdef FROM pg_indexes
    WHERE indexname = 'sync_jobs_one_running_per_provider'
  `;
  const indexDef = indexes[0]?.indexdef ?? "";
  check(indexes.length === 1, "partial unique index sync_jobs_one_running_per_provider exists");
  check(
    indexDef.includes("UNIQUE") && indexDef.toLowerCase().includes("where"),
    "that index is UNIQUE and partial",
    `definition was: ${indexDef || "(absent)"}`,
  );

  // 3. CHECK constraints
  const constraints = await prisma.$queryRaw<Array<{ conname: string }>>`
    SELECT con.conname FROM pg_constraint con WHERE con.contype = 'c'
  `;
  const constraintNames = new Set(constraints.map((row) => row.conname));
  for (const expected of EXPECTED_CHECKS) {
    check(constraintNames.has(expected), `check constraint ${expected} exists`);
  }

  // 4. No naive timestamps. A `timestamp without time zone` column silently
  //    drops the offset, which is exactly the bug requirement 1 forbids.
  const naive = await prisma.$queryRaw<Array<{ table_name: string; column_name: string }>>`
    SELECT table_name, column_name FROM information_schema.columns
    WHERE table_schema = 'public' AND data_type = 'timestamp without time zone'
  `;
  check(
    naive.length === 0,
    "all timestamp columns are timestamptz",
    naive.map((row) => `${row.table_name}.${row.column_name}`).join(", "),
  );

  // 5. Behavioural: the constraints must actually reject. Everything happens
  //    inside a transaction that is rolled back by throwing at the end, so
  //    verification never leaves rows behind.
  const behavioural: string[] = [];
  try {
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`
        INSERT INTO profiles (id, display_name, timezone, created_at, updated_at)
        VALUES (1, 'verify', 'Asia/Kolkata', now(), now())
        ON CONFLICT (id) DO NOTHING
      `;
      try {
        await tx.$executeRaw`
          INSERT INTO profiles (id, display_name, timezone, created_at, updated_at)
          VALUES (2, 'verify-2', 'UTC', now(), now())
        `;
        behavioural.push("FAIL: profiles accepted a second row");
      } catch {
        behavioural.push("PASS: profiles rejected a second row");
      }
      throw new Error("__rollback__");
    });
  } catch (error) {
    if (!(error instanceof Error) || error.message !== "__rollback__") throw error;
  }

  // NOTE: each negative check needs its OWN transaction. Postgres aborts the
  // entire transaction after a failed statement ("current transaction is
  // aborted, commands ignored until end of transaction block"), so a positive
  // check cannot follow a deliberate failure inside the same transaction.
  try {
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`
        INSERT INTO sync_jobs (id, provider, mode, trigger, status, created_at)
        VALUES ('verify-1', 'GITHUB', 'INCREMENTAL', 'MANUAL', 'RUNNING', now())
      `;
      try {
        await tx.$executeRaw`
          INSERT INTO sync_jobs (id, provider, mode, trigger, status, created_at)
          VALUES ('verify-2', 'GITHUB', 'INCREMENTAL', 'MANUAL', 'RUNNING', now())
        `;
        behavioural.push("FAIL: a second RUNNING job was accepted for GITHUB");
      } catch {
        behavioural.push("PASS: a second RUNNING job was rejected for GITHUB");
      }
      throw new Error("__rollback__");
    });
  } catch (error) {
    if (!(error instanceof Error) || error.message !== "__rollback__") throw error;
  }

  // Separate transaction: a second NON-RUNNING job must still be allowed, or
  // the index is missing its WHERE clause and would block sync history.
  try {
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`
        INSERT INTO sync_jobs (id, provider, mode, trigger, status, created_at)
        VALUES ('verify-3', 'GITHUB', 'INCREMENTAL', 'MANUAL', 'RUNNING', now())
      `;
      await tx.$executeRaw`
        INSERT INTO sync_jobs (id, provider, mode, trigger, status, created_at)
        VALUES ('verify-4', 'GITHUB', 'INCREMENTAL', 'MANUAL', 'SUCCESS', now())
      `;
      behavioural.push("PASS: a non-RUNNING job for the same provider was allowed");
      throw new Error("__rollback__");
    });
  } catch (error) {
    if (!(error instanceof Error) || error.message !== "__rollback__") {
      behavioural.push("FAIL: a non-RUNNING job for the same provider was rejected");
    }
  }

  for (const line of behavioural) {
    check(line.startsWith("PASS"), line.replace(/^(PASS|FAIL): /, ""), line);
  }

  // 6. Migration ledger
  const migrations = await prisma.$queryRaw<
    Array<{ migration_name: string; finished_at: Date | null; rolled_back_at: Date | null }>
  >`
    SELECT migration_name, finished_at, rolled_back_at FROM "_prisma_migrations"
    ORDER BY started_at
  `;
  check(migrations.length > 0, "at least one migration is recorded");
  check(
    migrations.every((row) => row.finished_at !== null && row.rolled_back_at === null),
    "every recorded migration finished and none was rolled back",
    migrations
      .filter((row) => row.finished_at === null || row.rolled_back_at !== null)
      .map((row) => row.migration_name)
      .join(", "),
  );

  process.stdout.write(`\nMigration verification: ${passes.length} passed, ${failures.length} failed\n`);
  if (failures.length > 0) {
    process.stdout.write("\nFailures:\n");
    for (const failure of failures) process.stdout.write(`  x ${failure}\n`);
    process.stdout.write("\n");
    process.exitCode = 1;
  } else {
    process.stdout.write("All structural and behavioural checks passed.\n\n");
  }
} finally {
  await prisma.$disconnect();
}
