-- AlterTable
ALTER TABLE "coding_day_summaries" ADD COLUMN     "previous_total_seconds" INTEGER,
ADD COLUMN     "provider_timezone" TEXT,
ADD COLUMN     "range_end" TIMESTAMPTZ(3),
ADD COLUMN     "range_start" TIMESTAMPTZ(3),
ADD COLUMN     "revision_count" INTEGER NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "contest_participations" ALTER COLUMN "old_rating" SET DATA TYPE DECIMAL(10,3),
ALTER COLUMN "new_rating" SET DATA TYPE DECIMAL(10,3),
ALTER COLUMN "rating_change" SET DATA TYPE DECIMAL(10,3);

-- AlterTable
ALTER TABLE "integrations" ADD COLUMN     "configured_at" TIMESTAMPTZ(3),
ADD COLUMN     "disabled_by_owner_at" TIMESTAMPTZ(3);

-- ---------------------------------------------------------------------------
-- Data migration 1: promote the exact LeetCode ratings into the real column.
--
-- Phase 4.2 kept fractional ratings in provider_metadata.ratingExact because
-- new_rating was an Int. Now that the column is DECIMAL(10,3) the exact value
-- belongs in it, so analytics can ORDER BY / AVG() it instead of every query
-- reaching into JSONB. The shadow copy is then removed, so there is exactly
-- one place a rating lives and the two cannot drift apart.
-- ---------------------------------------------------------------------------
UPDATE "contest_participations"
SET "new_rating" = ("provider_metadata" ->> 'ratingExact')::numeric
WHERE "provider_metadata" ? 'ratingExact'
  AND ("provider_metadata" ->> 'ratingExact') ~ '^-?[0-9]+(\.[0-9]+)?$';

UPDATE "contest_participations"
SET "provider_metadata" = "provider_metadata" - 'ratingExact'
WHERE "provider_metadata" ? 'ratingExact';

-- ---------------------------------------------------------------------------
-- Data migration 2: seed the enablement intent columns from observable facts.
--
-- `configured_at` marks "credentials have been seen for this provider". Any
-- integration that has ever synced successfully, or that holds an external
-- username, demonstrably was configured; created_at is the best lower bound we
-- have for when, and a lower bound is honest where a guess would not be.
--
-- `disabled_by_owner_at` is deliberately left NULL for every existing row. No
-- record of an explicit owner decision exists, so claiming one would invent
-- intent - and NULL is the safe direction: it means a configured provider gets
-- adopted rather than staying silently switched off.
-- ---------------------------------------------------------------------------
UPDATE "integrations"
SET "configured_at" = COALESCE("last_successful_sync_at", "created_at")
WHERE "configured_at" IS NULL
  AND ("last_successful_sync_at" IS NOT NULL OR "external_username" IS NOT NULL);
