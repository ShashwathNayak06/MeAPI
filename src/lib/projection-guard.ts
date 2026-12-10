/**
 * Refuses to run with a timezone that does not match the stored projections.
 *
 * ---------------------------------------------------------------------------
 * WHY THIS EXISTS INSTEAD OF A REBUILD
 * ---------------------------------------------------------------------------
 * Every `local_date` in this database is a DERIVED value: a UTC instant
 * bucketed into a calendar day using APP_TIMEZONE. Changing APP_TIMEZONE does
 * not re-derive them, so the stored dates keep describing the OLD zone while
 * every new row describes the new one. The result is a database where
 * 2026-12-09 means two different 24-hour windows depending on when the row was
 * written, and nothing in the data marks which.
 *
 * That corruption is silent and total: heatmaps, streaks, trends, daily
 * summaries and every day-boundary comparison would all be quietly wrong, and
 * no later rebuild could tell which rows needed fixing.
 *
 * The projection rebuild that would make a timezone change safe is deferred to
 * post-MVP. Until it exists, the honest behaviour is to REFUSE rather than to
 * proceed: a loud failure at boot is recoverable in one line, whereas a
 * corrupted projection is not recoverable at all.
 *
 * `profiles.timezone` is the stored answer. The seed writes it, and this
 * compares against it.
 */
import type { PrismaClient } from "../db/client.ts";

export class TimezoneProjectionMismatchError extends Error {
  readonly configured: string;
  readonly stored: string;

  constructor(configured: string, stored: string, rowCounts: Record<string, number>) {
    const populated = Object.entries(rowCounts)
      .filter(([, count]) => count > 0)
      .map(([table, count]) => `  ${table}: ${count} row(s)`)
      .join("\n");

    super(
      `APP_TIMEZONE is "${configured}" but the stored projections were built ` +
        `with "${stored}".\n\n` +
        `Every local_date in this database is derived from a UTC instant using ` +
        `the timezone in force when the row was written. Starting with a ` +
        `different one would leave these tables describing "${stored}" while ` +
        `new rows describe "${configured}" - two different 24-hour windows ` +
        `under the same date, with nothing in the data to tell them apart:\n` +
        `${populated}\n\n` +
        `The projection rebuild that would make this change safe is deferred ` +
        `to post-MVP (see docs/BACKLOG.md). Until then:\n\n` +
        `  - To keep your data: set APP_TIMEZONE back to "${stored}".\n` +
        `  - To change zone deliberately and discard derived projections: run\n` +
        `    the rebuild once it exists, or re-seed into an empty database.\n\n` +
        `Refusing to start is deliberate. A corrupted projection is silent and ` +
        `not recoverable; this failure is recoverable in one line.`,
    );
    this.name = "TimezoneProjectionMismatchError";
    this.configured = configured;
    this.stored = stored;
  }
}

export interface ProjectionGuardResult {
  readonly status: "OK" | "FIRST_RUN" | "ADOPTED";
  readonly timezone: string;
  readonly message: string | null;
}

/**
 * Compares APP_TIMEZONE with the timezone the stored projections were built in.
 *
 * Throws TimezoneProjectionMismatchError when they differ AND derived rows
 * exist. When they differ but NOTHING has been projected yet, the stored value
 * is simply adopted - there is nothing to corrupt, and refusing to start on an
 * empty database would be obstruction rather than safety.
 */
export async function assertTimezoneMatchesProjections(
  prisma: PrismaClient,
  configuredTimezone: string,
): Promise<ProjectionGuardResult> {
  const profile = await prisma.profile.findUnique({
    where: { id: 1 },
    select: { timezone: true },
  });

  if (profile === null) {
    return {
      status: "FIRST_RUN",
      timezone: configuredTimezone,
      message: "No profile row yet; run `bun run db:seed` to record the timezone.",
    };
  }
  if (profile.timezone === configuredTimezone) {
    return { status: "OK", timezone: configuredTimezone, message: null };
  }

  // The tables whose local_date / date columns are derived projections.
  const rowCounts = {
    activity_events: await prisma.activityEvent.count(),
    daily_metrics: await prisma.dailyMetric.count(),
    coding_day_summaries: await prisma.codingDaySummary.count(),
    github_commits: await prisma.githubCommit.count(),
    github_contribution_days: await prisma.githubContributionDay.count(),
    problem_submissions: await prisma.problemSubmission.count(),
    contest_participations: await prisma.contestParticipation.count(),
  };
  const total = Object.values(rowCounts).reduce((sum, count) => sum + count, 0);

  if (total === 0) {
    // Nothing derived exists, so adopting the new zone corrupts nothing.
    await prisma.profile.update({
      where: { id: 1 },
      data: { timezone: configuredTimezone },
    });
    return {
      status: "ADOPTED",
      timezone: configuredTimezone,
      message:
        `No derived projections exist yet, so APP_TIMEZONE "${configuredTimezone}" ` +
        `was adopted in place of "${profile.timezone}". Had any been stored, ` +
        `this would have been refused.`,
    };
  }

  throw new TimezoneProjectionMismatchError(configuredTimezone, profile.timezone, rowCounts);
}
