-- AlterTable
ALTER TABLE "provider_coverage" ADD COLUMN     "limitations" JSONB NOT NULL DEFAULT '[]';

-- AlterTable
ALTER TABLE "sync_jobs" ADD COLUMN     "capabilities_completed" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "capabilities_total" INTEGER,
ADD COLUMN     "current_capability" TEXT,
ADD COLUMN     "heartbeat_at" TIMESTAMPTZ(3),
ADD COLUMN     "records_failed" INTEGER NOT NULL DEFAULT 0;
