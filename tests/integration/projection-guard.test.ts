/**
 * The timezone projection guard.
 *
 * Every `local_date` in this database is derived from a UTC instant using
 * APP_TIMEZONE at write time. Changing APP_TIMEZONE does not re-derive them,
 * so old rows would keep describing the old zone while new rows describe the
 * new one - two different 24-hour windows under the same date, with nothing in
 * the data to tell them apart. The rebuild that would make the change safe is
 * deferred post-MVP, so until then the only safe behaviour is to refuse.
 *
 * These tests pin the three outcomes: refuse when projections exist, adopt
 * when nothing is derived yet, and pass silently when the zones agree.
 */
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { createPrismaClient } from "../../src/db/client.ts";
import {
  assertTimezoneMatchesProjections,
  TimezoneProjectionMismatchError,
} from "../../src/lib/projection-guard.ts";
import { loadTestEnv } from "../helpers/app.ts";
import { assertTestDatabase } from "../helpers/database-guard.ts";

const env = loadTestEnv();
const prisma = createPrismaClient({ databaseUrl: env.DATABASE_URL });

async function reset(storedTimezone: string | null): Promise<void> {
  await assertTestDatabase(prisma);
  await prisma.$executeRawUnsafe(`
    TRUNCATE TABLE activity_events, daily_metrics, coding_breakdowns,
      coding_day_summaries, problem_submissions, problem_tags, problems, tags,
      contest_participations, contests, github_commits, github_pull_requests,
      github_issues, github_repository_languages, github_contribution_days,
      github_repositories, metric_snapshots, provider_coverage, coverage_gaps,
      sync_logs, sync_jobs
    RESTART IDENTITY CASCADE
  `);
  await prisma.profile.deleteMany({});
  if (storedTimezone !== null) {
    await prisma.profile.create({
      data: { id: 1, displayName: "Owner", timezone: storedTimezone },
    });
  }
}

/**
 * Captures a rejection without `rejects.toThrow`.
 *
 * `expect(promise).rejects.toThrow(Class)` hangs in this runner, so every
 * rejection here is caught explicitly - the same reason the activity suite
 * stopped asserting a Prisma constraint violation that way.
 */
async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
    return null;
  } catch (caught) {
    return caught;
  }
}

/** One derived row, so the guard has something to protect. */
async function projectOneRow(): Promise<void> {
  await prisma.activityEvent.create({
    data: {
      provider: "GITHUB",
      domain: "SOFTWARE_DEVELOPMENT",
      type: "commit",
      externalRef: "tz-guard",
      occurredAt: new Date("2026-12-09T18:45:00.000Z"),
      // 18:45Z is already 2026-12-10 in Asia/Kolkata and still 2026-12-09 in
      // UTC - exactly the kind of row a zone change would silently relabel.
      localDate: new Date("2026-12-10T00:00:00.000Z"),
      title: "commit",
      sourceTable: "github_commits",
      sourceId: "tz-guard",
    },
  });
}

afterAll(async () => {
  await reset("Asia/Kolkata");
  await prisma.$disconnect();
});

describe("timezone projection guard", () => {
  beforeEach(async () => {
    await reset("Asia/Kolkata");
  });

  test("passes silently when the configured zone matches the stored one", async () => {
    await projectOneRow();
    const result = await assertTimezoneMatchesProjections(prisma, "Asia/Kolkata");
    expect(result.status).toBe("OK");
    expect(result.message).toBeNull();
  });

  test("REFUSES when projections exist under a different zone", async () => {
    await projectOneRow();
    const error = await rejection(
      assertTimezoneMatchesProjections(prisma, "America/New_York"),
    );
    expect(error).toBeInstanceOf(TimezoneProjectionMismatchError);
  });

  test("the refusal names both zones, the affected rows, and the way out", async () => {
    await projectOneRow();
    const error = await rejection(
      assertTimezoneMatchesProjections(prisma, "Europe/London"),
    );
    expect(error).toBeInstanceOf(TimezoneProjectionMismatchError);
    const message = (error as Error).message;
    expect(message).toContain("Europe/London");
    expect(message).toContain("Asia/Kolkata");
    expect(message).toContain("activity_events: 1 row(s)");
    // An operator must be able to recover without reading the source.
    expect(message).toMatch(/set APP_TIMEZONE back to/i);
    expect(message).toMatch(/docs\/BACKLOG\.md/);
  });

  test("the stored timezone is NOT changed by a refusal", async () => {
    await projectOneRow();
    expect(
      await rejection(assertTimezoneMatchesProjections(prisma, "America/New_York")),
    ).toBeInstanceOf(TimezoneProjectionMismatchError);
    const profile = await prisma.profile.findUniqueOrThrow({ where: { id: 1 } });
    // A failed guard must leave the database exactly as it was, or a second
    // boot would succeed against corrupted projections.
    expect(profile.timezone).toBe("Asia/Kolkata");
  });

  test("ADOPTS a new zone when nothing has been projected yet", async () => {
    // Nothing derived exists, so there is nothing to corrupt. Refusing here
    // would be obstruction rather than safety.
    const result = await assertTimezoneMatchesProjections(prisma, "America/New_York");
    expect(result.status).toBe("ADOPTED");
    expect(result.timezone).toBe("America/New_York");
    const profile = await prisma.profile.findUniqueOrThrow({ where: { id: 1 } });
    expect(profile.timezone).toBe("America/New_York");
  });

  test("a single derived row in ANY projected table is enough to refuse", async () => {
    // Not just activity_events: every table with a derived date column counts.
    await prisma.codingDaySummary.create({
      data: {
        provider: "WAKATIME",
        date: new Date("2026-12-09T00:00:00.000Z"),
        totalSeconds: 0,
        isFinalized: true,
      },
    });
    expect(
      await rejection(assertTimezoneMatchesProjections(prisma, "America/New_York")),
    ).toBeInstanceOf(TimezoneProjectionMismatchError);
  });

  test("reports FIRST_RUN with no profile row rather than throwing", async () => {
    await reset(null);
    const result = await assertTimezoneMatchesProjections(prisma, "Asia/Kolkata");
    expect(result.status).toBe("FIRST_RUN");
    expect(result.message).toMatch(/db:seed/);
  });
});
