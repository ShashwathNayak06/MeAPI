-- CreateEnum
CREATE TYPE "TimestampPrecision" AS ENUM ('EXACT', 'DATE_ONLY');

-- CreateEnum
CREATE TYPE "EventProvenance" AS ENUM ('PROVIDER_EVENT', 'PROVIDER_DAILY_SUMMARY', 'DERIVED');

-- CreateEnum
CREATE TYPE "CoverageKind" AS ENUM ('SNAPSHOT', 'EVENT_HISTORY', 'DAILY_COVERAGE', 'LIFETIME_REPORTED');

-- AlterTable
ALTER TABLE "activity_events" ADD COLUMN     "provenance" "EventProvenance" NOT NULL DEFAULT 'PROVIDER_EVENT',
ADD COLUMN     "timestamp_precision" "TimestampPrecision" NOT NULL DEFAULT 'EXACT';

-- AlterTable
ALTER TABLE "provider_coverage" ADD COLUMN     "coverage_kind" "CoverageKind" NOT NULL DEFAULT 'EVENT_HISTORY';

-- CreateIndex
CREATE INDEX "activity_events_occurred_at_id_idx" ON "activity_events"("occurred_at" DESC, "id" DESC);

-- CreateIndex
CREATE INDEX "activity_events_is_private_local_date_idx" ON "activity_events"("is_private", "local_date");

-- ---------------------------------------------------------------------------
-- Data migration 1: real provenance on existing activity events.
--
-- `source_table` held the literal string "provider" for every row, which names
-- no table and cannot be followed back to anything. Each event type maps to
-- exactly one source table. `source_id` stays the NATURAL key within that
-- table (commit sha, submission id, contest external id) rather than the
-- surrogate row id: the natural key is what the adapter knows at projection
-- time, and every one of these tables has a unique constraint on it.
-- ---------------------------------------------------------------------------
UPDATE "activity_events" SET "source_table" = CASE "type"
    WHEN 'commit'         THEN 'github_commits'
    WHEN 'pull_request'   THEN 'github_pull_requests'
    WHEN 'issue'          THEN 'github_issues'
    WHEN 'problem_solved' THEN 'problem_submissions'
    WHEN 'contest'        THEN 'contest_participations'
    WHEN 'coding_time'    THEN 'coding_day_summaries'
    ELSE 'unknown'
  END
WHERE "source_table" = 'provider';

-- ---------------------------------------------------------------------------
-- Data migration 2: daily aggregates are not instants.
--
-- A WakaTime day covers 00:00-23:59 in the account's timezone and has no
-- single moment. Its `occurred_at` is a sort key, not a measurement.
-- ---------------------------------------------------------------------------
UPDATE "activity_events"
SET "timestamp_precision" = 'DATE_ONLY', "provenance" = 'PROVIDER_DAILY_SUMMARY'
WHERE "type" = 'coding_time';

-- ---------------------------------------------------------------------------
-- Data migration 3: classify existing coverage rows by what they assert.
-- ---------------------------------------------------------------------------
UPDATE "provider_coverage" SET "coverage_kind" = 'SNAPSHOT'
WHERE "capability" IN ('profile', 'repositories', 'problem_metadata');

UPDATE "provider_coverage" SET "coverage_kind" = 'DAILY_COVERAGE'
WHERE "capability" IN ('contributions', 'daily_summaries');

UPDATE "provider_coverage" SET "coverage_kind" = 'LIFETIME_REPORTED'
WHERE ("provider" = 'LEETCODE' AND "capability" IN ('profile', 'topics'))
   OR ("provider" = 'WAKATIME' AND "capability" = 'all_time');

-- Everything else is itemised event history: commits, submissions, contests,
-- pull_requests, issues, recent_submissions.
UPDATE "provider_coverage" SET "coverage_kind" = 'EVENT_HISTORY'
WHERE "capability" IN (
  'commits', 'pull_requests', 'issues', 'submissions', 'contests', 'recent_submissions'
);

-- ---------------------------------------------------------------------------
-- Data migration 4: retract the false historical claim made by snapshots.
--
-- Phase 4 recorded the REQUESTED window on every capability, so a profile
-- snapshot taken once on 2026-12-10 claimed coverage of 2026-09-10..2026-12-10
-- - asserting three months of profile history that was never held. A snapshot
-- series can only honestly claim the dates it was actually taken on, and the
-- only one we can prove is the most recent.
--
-- Collapsing earliest to latest therefore UNDER-claims where repeated
-- snapshots did happen, which is the correct direction to be wrong in: the
-- series rebuilds itself as syncs run, whereas a false three-month claim never
-- corrects itself.
-- ---------------------------------------------------------------------------
UPDATE "provider_coverage"
SET "earliest_synced_date" = "latest_synced_date"
WHERE "coverage_kind" IN ('SNAPSHOT', 'LIFETIME_REPORTED')
  AND "earliest_synced_date" IS NOT NULL
  AND "latest_synced_date" IS NOT NULL
  AND "earliest_synced_date" < "latest_synced_date";
