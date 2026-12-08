-- CreateEnum
CREATE TYPE "Provider" AS ENUM ('GITHUB', 'LEETCODE', 'CODEFORCES', 'WAKATIME');

-- CreateEnum
CREATE TYPE "SyncMode" AS ENUM ('FULL_BACKFILL', 'INCREMENTAL');

-- CreateEnum
CREATE TYPE "SyncTrigger" AS ENUM ('SCHEDULED', 'MANUAL', 'STARTUP');

-- CreateEnum
CREATE TYPE "SyncStatus" AS ENUM ('PENDING', 'RUNNING', 'SUCCESS', 'PARTIAL_SUCCESS', 'FAILED', 'SKIPPED');

-- CreateEnum
CREATE TYPE "LogLevel" AS ENUM ('DEBUG', 'INFO', 'WARN', 'ERROR');

-- CreateEnum
CREATE TYPE "ActivityDomain" AS ENUM ('SOFTWARE_DEVELOPMENT', 'PROBLEM_SOLVING', 'TIME_TRACKING', 'MEDIA', 'GAMING', 'FITNESS', 'FINANCE', 'CALENDAR', 'READING', 'LEARNING', 'CUSTOM');

-- CreateEnum
CREATE TYPE "CoverageGapReason" AS ENUM ('PROVIDER_UNAVAILABLE', 'RATE_LIMITED', 'PLAN_RESTRICTED', 'NOT_SUPPORTED_BY_PROVIDER', 'SYNC_FAILED', 'BEFORE_ACCOUNT_CREATION');

-- CreateEnum
CREATE TYPE "Difficulty" AS ENUM ('EASY', 'MEDIUM', 'HARD', 'UNKNOWN');

-- CreateEnum
CREATE TYPE "SubmissionVerdict" AS ENUM ('ACCEPTED', 'WRONG_ANSWER', 'TIME_LIMIT_EXCEEDED', 'MEMORY_LIMIT_EXCEEDED', 'RUNTIME_ERROR', 'COMPILE_ERROR', 'PARTIAL', 'PENDING', 'OTHER');

-- CreateEnum
CREATE TYPE "PullRequestState" AS ENUM ('OPEN', 'CLOSED', 'MERGED');

-- CreateEnum
CREATE TYPE "IssueState" AS ENUM ('OPEN', 'CLOSED');

-- CreateEnum
CREATE TYPE "BreakdownDimension" AS ENUM ('LANGUAGE', 'PROJECT', 'EDITOR', 'OPERATING_SYSTEM', 'CATEGORY', 'MACHINE');

-- CreateEnum
CREATE TYPE "Granularity" AS ENUM ('DAY', 'WEEK', 'MONTH', 'YEAR', 'ALL_TIME');

-- CreateTable
CREATE TABLE "profiles" (
    "id" INTEGER NOT NULL DEFAULT 1,
    "display_name" TEXT NOT NULL,
    "headline" TEXT,
    "bio" TEXT,
    "email" TEXT,
    "avatar_url" TEXT,
    "location_label" TEXT,
    "website_url" TEXT,
    "timezone" TEXT NOT NULL DEFAULT 'Asia/Kolkata',
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "profiles_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "integrations" (
    "id" TEXT NOT NULL,
    "provider" "Provider" NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "external_username" TEXT,
    "display_label" TEXT,
    "sync_interval_minutes" INTEGER NOT NULL DEFAULT 360,
    "last_attempted_sync_at" TIMESTAMPTZ(3),
    "last_successful_sync_at" TIMESTAMPTZ(3),
    "cursor" TEXT,
    "consecutive_failures" INTEGER NOT NULL DEFAULT 0,
    "backoff_until" TIMESTAMPTZ(3),
    "last_error_message" TEXT,
    "settings" JSONB NOT NULL DEFAULT '{}',
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "integrations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "api_keys" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "key_prefix" TEXT NOT NULL,
    "key_hash" TEXT NOT NULL,
    "scopes" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "last_used_at" TIMESTAMPTZ(3),
    "expires_at" TIMESTAMPTZ(3),
    "revoked_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "api_keys_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sync_jobs" (
    "id" TEXT NOT NULL,
    "provider" "Provider" NOT NULL,
    "mode" "SyncMode" NOT NULL,
    "trigger" "SyncTrigger" NOT NULL,
    "status" "SyncStatus" NOT NULL DEFAULT 'PENDING',
    "attempt" INTEGER NOT NULL DEFAULT 1,
    "window_start" TIMESTAMPTZ(3),
    "window_end" TIMESTAMPTZ(3),
    "cursor_before" TEXT,
    "cursor_after" TEXT,
    "started_at" TIMESTAMPTZ(3),
    "finished_at" TIMESTAMPTZ(3),
    "duration_ms" INTEGER,
    "request_count" INTEGER NOT NULL DEFAULT 0,
    "records_fetched" INTEGER NOT NULL DEFAULT 0,
    "records_created" INTEGER NOT NULL DEFAULT 0,
    "records_updated" INTEGER NOT NULL DEFAULT 0,
    "records_skipped" INTEGER NOT NULL DEFAULT 0,
    "error_kind" TEXT,
    "error_message" TEXT,
    "degraded_capabilities" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "integration_id" TEXT,

    CONSTRAINT "sync_jobs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sync_logs" (
    "id" TEXT NOT NULL,
    "sync_job_id" TEXT NOT NULL,
    "provider" "Provider" NOT NULL,
    "level" "LogLevel" NOT NULL,
    "step" TEXT NOT NULL,
    "message" TEXT NOT NULL,
    "meta" JSONB,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "sync_logs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "github_repositories" (
    "id" TEXT NOT NULL,
    "external_id" TEXT NOT NULL,
    "name_with_owner" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "owner_login" TEXT NOT NULL,
    "is_private" BOOLEAN NOT NULL DEFAULT false,
    "is_fork" BOOLEAN NOT NULL DEFAULT false,
    "is_archived" BOOLEAN NOT NULL DEFAULT false,
    "description" TEXT,
    "primary_language" TEXT,
    "homepage_url" TEXT,
    "html_url" TEXT NOT NULL,
    "topics" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "stargazer_count" INTEGER NOT NULL DEFAULT 0,
    "fork_count" INTEGER NOT NULL DEFAULT 0,
    "watcher_count" INTEGER NOT NULL DEFAULT 0,
    "open_issue_count" INTEGER NOT NULL DEFAULT 0,
    "disk_usage_kb" INTEGER NOT NULL DEFAULT 0,
    "default_branch" TEXT,
    "repo_created_at" TIMESTAMPTZ(3),
    "repo_updated_at" TIMESTAMPTZ(3),
    "pushed_at" TIMESTAMPTZ(3),
    "last_synced_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "commit_cursor" TIMESTAMPTZ(3),
    "provider_metadata" JSONB NOT NULL DEFAULT '{}',

    CONSTRAINT "github_repositories_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "github_repository_languages" (
    "id" TEXT NOT NULL,
    "repository_id" TEXT NOT NULL,
    "language_name" TEXT NOT NULL,
    "bytes" BIGINT NOT NULL,

    CONSTRAINT "github_repository_languages_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "github_commits" (
    "id" TEXT NOT NULL,
    "repository_id" TEXT NOT NULL,
    "sha" TEXT NOT NULL,
    "message_headline" TEXT NOT NULL,
    "committed_at" TIMESTAMPTZ(3) NOT NULL,
    "authored_at" TIMESTAMPTZ(3),
    "local_date" DATE NOT NULL,
    "additions" INTEGER,
    "deletions" INTEGER,
    "changed_files" INTEGER,
    "parent_count" INTEGER NOT NULL DEFAULT 1,
    "is_merge_commit" BOOLEAN NOT NULL DEFAULT false,
    "author_login" TEXT,
    "author_email_hash" TEXT,
    "html_url" TEXT NOT NULL,

    CONSTRAINT "github_commits_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "github_contribution_days" (
    "date" DATE NOT NULL,
    "total_contributions" INTEGER NOT NULL,
    "commit_contributions" INTEGER NOT NULL DEFAULT 0,
    "issue_contributions" INTEGER NOT NULL DEFAULT 0,
    "pull_request_contributions" INTEGER NOT NULL DEFAULT 0,
    "pull_request_review_contributions" INTEGER NOT NULL DEFAULT 0,
    "restricted_contributions" INTEGER NOT NULL DEFAULT 0,
    "source_window_start" DATE NOT NULL,
    "synced_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "github_contribution_days_pkey" PRIMARY KEY ("date")
);

-- CreateTable
CREATE TABLE "github_pull_requests" (
    "id" TEXT NOT NULL,
    "external_id" TEXT NOT NULL,
    "repository_id" TEXT,
    "repo_name_with_owner" TEXT NOT NULL,
    "number" INTEGER NOT NULL,
    "title" TEXT NOT NULL,
    "state" "PullRequestState" NOT NULL,
    "is_draft" BOOLEAN NOT NULL DEFAULT false,
    "merged" BOOLEAN NOT NULL DEFAULT false,
    "additions" INTEGER NOT NULL DEFAULT 0,
    "deletions" INTEGER NOT NULL DEFAULT 0,
    "changed_files" INTEGER NOT NULL DEFAULT 0,
    "comment_count" INTEGER NOT NULL DEFAULT 0,
    "opened_at" TIMESTAMPTZ(3) NOT NULL,
    "closed_at" TIMESTAMPTZ(3),
    "merged_at" TIMESTAMPTZ(3),
    "local_date" DATE NOT NULL,
    "html_url" TEXT NOT NULL,
    "is_private_repo" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "github_pull_requests_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "github_issues" (
    "id" TEXT NOT NULL,
    "external_id" TEXT NOT NULL,
    "repository_id" TEXT,
    "repo_name_with_owner" TEXT NOT NULL,
    "number" INTEGER NOT NULL,
    "title" TEXT NOT NULL,
    "state" "IssueState" NOT NULL,
    "comment_count" INTEGER NOT NULL DEFAULT 0,
    "opened_at" TIMESTAMPTZ(3) NOT NULL,
    "closed_at" TIMESTAMPTZ(3),
    "local_date" DATE NOT NULL,
    "html_url" TEXT NOT NULL,
    "is_private_repo" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "github_issues_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "problems" (
    "id" TEXT NOT NULL,
    "provider" "Provider" NOT NULL,
    "external_id" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "slug" TEXT,
    "url" TEXT,
    "difficulty" "Difficulty" NOT NULL DEFAULT 'UNKNOWN',
    "rating_value" INTEGER,
    "contest_external_id" TEXT,
    "problem_index" TEXT,
    "metadata" JSONB NOT NULL DEFAULT '{}',
    "first_seen_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "problems_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "tags" (
    "id" TEXT NOT NULL,
    "provider" "Provider" NOT NULL,
    "slug" TEXT NOT NULL,
    "name" TEXT NOT NULL,

    CONSTRAINT "tags_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "problem_tags" (
    "problem_id" TEXT NOT NULL,
    "tag_id" TEXT NOT NULL,

    CONSTRAINT "problem_tags_pkey" PRIMARY KEY ("problem_id","tag_id")
);

-- CreateTable
CREATE TABLE "problem_submissions" (
    "id" TEXT NOT NULL,
    "provider" "Provider" NOT NULL,
    "external_id" TEXT NOT NULL,
    "problem_id" TEXT,
    "submitted_at" TIMESTAMPTZ(3) NOT NULL,
    "local_date" DATE NOT NULL,
    "verdict" "SubmissionVerdict" NOT NULL,
    "raw_verdict" TEXT NOT NULL,
    "is_accepted" BOOLEAN NOT NULL,
    "language" TEXT,
    "runtime_ms" INTEGER,
    "memory_bytes" BIGINT,
    "passed_test_count" INTEGER,
    "contest_external_id" TEXT,
    "participant_type" TEXT,
    "url" TEXT,
    "provider_metadata" JSONB NOT NULL DEFAULT '{}',

    CONSTRAINT "problem_submissions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "contests" (
    "id" TEXT NOT NULL,
    "provider" "Provider" NOT NULL,
    "external_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "started_at" TIMESTAMPTZ(3),
    "duration_seconds" INTEGER,
    "url" TEXT,

    CONSTRAINT "contests_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "contest_participations" (
    "id" TEXT NOT NULL,
    "provider" "Provider" NOT NULL,
    "contest_id" TEXT NOT NULL,
    "rank" INTEGER,
    "old_rating" INTEGER,
    "new_rating" INTEGER,
    "rating_change" INTEGER,
    "problems_solved" INTEGER,
    "total_problems" INTEGER,
    "top_percentage" DECIMAL(6,3),
    "participated_at" TIMESTAMPTZ(3) NOT NULL,
    "local_date" DATE NOT NULL,
    "provider_metadata" JSONB NOT NULL DEFAULT '{}',

    CONSTRAINT "contest_participations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "coding_day_summaries" (
    "id" TEXT NOT NULL,
    "provider" "Provider" NOT NULL,
    "date" DATE NOT NULL,
    "total_seconds" INTEGER NOT NULL,
    "human_readable_total" TEXT,
    "is_finalized" BOOLEAN NOT NULL DEFAULT false,
    "synced_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "provider_metadata" JSONB NOT NULL DEFAULT '{}',

    CONSTRAINT "coding_day_summaries_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "coding_breakdowns" (
    "id" TEXT NOT NULL,
    "summary_id" TEXT NOT NULL,
    "dimension" "BreakdownDimension" NOT NULL,
    "name" TEXT NOT NULL,
    "seconds" INTEGER NOT NULL,
    "percent" DECIMAL(6,3),

    CONSTRAINT "coding_breakdowns_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "activity_events" (
    "id" TEXT NOT NULL,
    "provider" "Provider" NOT NULL,
    "domain" "ActivityDomain" NOT NULL,
    "type" TEXT NOT NULL,
    "external_ref" TEXT NOT NULL,
    "occurred_at" TIMESTAMPTZ(3) NOT NULL,
    "local_date" DATE NOT NULL,
    "title" TEXT NOT NULL,
    "description" TEXT,
    "url" TEXT,
    "quantity" DECIMAL(14,4) NOT NULL DEFAULT 1,
    "unit" TEXT NOT NULL DEFAULT 'count',
    "is_private" BOOLEAN NOT NULL DEFAULT false,
    "source_table" TEXT NOT NULL,
    "source_id" TEXT NOT NULL,
    "provider_metadata" JSONB NOT NULL DEFAULT '{}',

    CONSTRAINT "activity_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "daily_metrics" (
    "id" TEXT NOT NULL,
    "provider" "Provider" NOT NULL,
    "date" DATE NOT NULL,
    "metric_key" TEXT NOT NULL,
    "value" DECIMAL(18,4) NOT NULL,
    "unit" TEXT NOT NULL DEFAULT 'count',
    "computed_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "daily_metrics_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "provider_coverage" (
    "id" TEXT NOT NULL,
    "provider" "Provider" NOT NULL,
    "capability" TEXT NOT NULL,
    "earliest_synced_date" DATE,
    "latest_synced_date" DATE,
    "backfill_completed" BOOLEAN NOT NULL DEFAULT false,
    "history_limit_reason" TEXT,
    "last_verified_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "provider_coverage_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "coverage_gaps" (
    "id" TEXT NOT NULL,
    "provider" "Provider" NOT NULL,
    "capability" TEXT NOT NULL,
    "start_date" DATE NOT NULL,
    "end_date" DATE NOT NULL,
    "reason" "CoverageGapReason" NOT NULL,
    "detail" TEXT,
    "detected_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolved_at" TIMESTAMPTZ(3),

    CONSTRAINT "coverage_gaps_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "metric_snapshots" (
    "id" TEXT NOT NULL,
    "metric_key" TEXT NOT NULL,
    "provider" "Provider",
    "granularity" "Granularity" NOT NULL,
    "period_start" DATE NOT NULL,
    "period_end" DATE NOT NULL,
    "value" DECIMAL(18,4) NOT NULL,
    "unit" TEXT NOT NULL DEFAULT 'count',
    "definition_version" INTEGER NOT NULL DEFAULT 1,
    "metadata" JSONB NOT NULL DEFAULT '{}',
    "computed_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "metric_snapshots_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "integrations_provider_key" ON "integrations"("provider");

-- CreateIndex
CREATE UNIQUE INDEX "api_keys_key_prefix_key" ON "api_keys"("key_prefix");

-- CreateIndex
CREATE UNIQUE INDEX "api_keys_key_hash_key" ON "api_keys"("key_hash");

-- CreateIndex
CREATE INDEX "sync_jobs_provider_created_at_idx" ON "sync_jobs"("provider", "created_at" DESC);

-- CreateIndex
CREATE INDEX "sync_jobs_status_idx" ON "sync_jobs"("status");

-- CreateIndex
CREATE INDEX "sync_logs_sync_job_id_created_at_idx" ON "sync_logs"("sync_job_id", "created_at");

-- CreateIndex
CREATE INDEX "sync_logs_provider_level_created_at_idx" ON "sync_logs"("provider", "level", "created_at" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "github_repositories_external_id_key" ON "github_repositories"("external_id");

-- CreateIndex
CREATE UNIQUE INDEX "github_repositories_name_with_owner_key" ON "github_repositories"("name_with_owner");

-- CreateIndex
CREATE INDEX "github_repositories_is_private_idx" ON "github_repositories"("is_private");

-- CreateIndex
CREATE INDEX "github_repositories_pushed_at_idx" ON "github_repositories"("pushed_at" DESC);

-- CreateIndex
CREATE INDEX "github_repository_languages_language_name_idx" ON "github_repository_languages"("language_name");

-- CreateIndex
CREATE UNIQUE INDEX "github_repository_languages_repository_id_language_name_key" ON "github_repository_languages"("repository_id", "language_name");

-- CreateIndex
CREATE INDEX "github_commits_committed_at_idx" ON "github_commits"("committed_at" DESC);

-- CreateIndex
CREATE INDEX "github_commits_local_date_idx" ON "github_commits"("local_date");

-- CreateIndex
CREATE UNIQUE INDEX "github_commits_repository_id_sha_key" ON "github_commits"("repository_id", "sha");

-- CreateIndex
CREATE UNIQUE INDEX "github_pull_requests_external_id_key" ON "github_pull_requests"("external_id");

-- CreateIndex
CREATE INDEX "github_pull_requests_opened_at_idx" ON "github_pull_requests"("opened_at" DESC);

-- CreateIndex
CREATE INDEX "github_pull_requests_state_idx" ON "github_pull_requests"("state");

-- CreateIndex
CREATE INDEX "github_pull_requests_local_date_idx" ON "github_pull_requests"("local_date");

-- CreateIndex
CREATE UNIQUE INDEX "github_issues_external_id_key" ON "github_issues"("external_id");

-- CreateIndex
CREATE INDEX "github_issues_opened_at_idx" ON "github_issues"("opened_at" DESC);

-- CreateIndex
CREATE INDEX "github_issues_local_date_idx" ON "github_issues"("local_date");

-- CreateIndex
CREATE INDEX "problems_provider_difficulty_idx" ON "problems"("provider", "difficulty");

-- CreateIndex
CREATE INDEX "problems_provider_rating_value_idx" ON "problems"("provider", "rating_value");

-- CreateIndex
CREATE UNIQUE INDEX "problems_provider_external_id_key" ON "problems"("provider", "external_id");

-- CreateIndex
CREATE UNIQUE INDEX "tags_provider_slug_key" ON "tags"("provider", "slug");

-- CreateIndex
CREATE INDEX "problem_tags_tag_id_idx" ON "problem_tags"("tag_id");

-- CreateIndex
CREATE INDEX "problem_submissions_provider_submitted_at_idx" ON "problem_submissions"("provider", "submitted_at" DESC);

-- CreateIndex
CREATE INDEX "problem_submissions_local_date_idx" ON "problem_submissions"("local_date");

-- CreateIndex
CREATE INDEX "problem_submissions_provider_is_accepted_idx" ON "problem_submissions"("provider", "is_accepted");

-- CreateIndex
CREATE UNIQUE INDEX "problem_submissions_provider_external_id_key" ON "problem_submissions"("provider", "external_id");

-- CreateIndex
CREATE INDEX "contests_provider_started_at_idx" ON "contests"("provider", "started_at" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "contests_provider_external_id_key" ON "contests"("provider", "external_id");

-- CreateIndex
CREATE UNIQUE INDEX "contest_participations_contest_id_key" ON "contest_participations"("contest_id");

-- CreateIndex
CREATE INDEX "contest_participations_provider_participated_at_idx" ON "contest_participations"("provider", "participated_at");

-- CreateIndex
CREATE INDEX "coding_day_summaries_date_idx" ON "coding_day_summaries"("date" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "coding_day_summaries_provider_date_key" ON "coding_day_summaries"("provider", "date");

-- CreateIndex
CREATE INDEX "coding_breakdowns_dimension_name_idx" ON "coding_breakdowns"("dimension", "name");

-- CreateIndex
CREATE UNIQUE INDEX "coding_breakdowns_summary_id_dimension_name_key" ON "coding_breakdowns"("summary_id", "dimension", "name");

-- CreateIndex
CREATE INDEX "activity_events_occurred_at_idx" ON "activity_events"("occurred_at" DESC);

-- CreateIndex
CREATE INDEX "activity_events_local_date_provider_idx" ON "activity_events"("local_date", "provider");

-- CreateIndex
CREATE INDEX "activity_events_provider_type_occurred_at_idx" ON "activity_events"("provider", "type", "occurred_at" DESC);

-- CreateIndex
CREATE INDEX "activity_events_domain_occurred_at_idx" ON "activity_events"("domain", "occurred_at" DESC);

-- CreateIndex
CREATE INDEX "activity_events_is_private_idx" ON "activity_events"("is_private");

-- CreateIndex
CREATE UNIQUE INDEX "activity_events_provider_type_external_ref_key" ON "activity_events"("provider", "type", "external_ref");

-- CreateIndex
CREATE INDEX "daily_metrics_date_idx" ON "daily_metrics"("date" DESC);

-- CreateIndex
CREATE INDEX "daily_metrics_metric_key_date_idx" ON "daily_metrics"("metric_key", "date" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "daily_metrics_provider_date_metric_key_key" ON "daily_metrics"("provider", "date", "metric_key");

-- CreateIndex
CREATE UNIQUE INDEX "provider_coverage_provider_capability_key" ON "provider_coverage"("provider", "capability");

-- CreateIndex
CREATE INDEX "coverage_gaps_provider_capability_resolved_at_idx" ON "coverage_gaps"("provider", "capability", "resolved_at");

-- CreateIndex
CREATE UNIQUE INDEX "coverage_gaps_provider_capability_start_date_end_date_key" ON "coverage_gaps"("provider", "capability", "start_date", "end_date");

-- CreateIndex
CREATE INDEX "metric_snapshots_metric_key_period_start_idx" ON "metric_snapshots"("metric_key", "period_start" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "metric_snapshots_metric_key_provider_granularity_period_sta_key" ON "metric_snapshots"("metric_key", "provider", "granularity", "period_start");

-- AddForeignKey
ALTER TABLE "sync_jobs" ADD CONSTRAINT "sync_jobs_integration_id_fkey" FOREIGN KEY ("integration_id") REFERENCES "integrations"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "sync_logs" ADD CONSTRAINT "sync_logs_sync_job_id_fkey" FOREIGN KEY ("sync_job_id") REFERENCES "sync_jobs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "github_repository_languages" ADD CONSTRAINT "github_repository_languages_repository_id_fkey" FOREIGN KEY ("repository_id") REFERENCES "github_repositories"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "github_commits" ADD CONSTRAINT "github_commits_repository_id_fkey" FOREIGN KEY ("repository_id") REFERENCES "github_repositories"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "github_pull_requests" ADD CONSTRAINT "github_pull_requests_repository_id_fkey" FOREIGN KEY ("repository_id") REFERENCES "github_repositories"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "github_issues" ADD CONSTRAINT "github_issues_repository_id_fkey" FOREIGN KEY ("repository_id") REFERENCES "github_repositories"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "problem_tags" ADD CONSTRAINT "problem_tags_problem_id_fkey" FOREIGN KEY ("problem_id") REFERENCES "problems"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "problem_tags" ADD CONSTRAINT "problem_tags_tag_id_fkey" FOREIGN KEY ("tag_id") REFERENCES "tags"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "problem_submissions" ADD CONSTRAINT "problem_submissions_problem_id_fkey" FOREIGN KEY ("problem_id") REFERENCES "problems"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "contest_participations" ADD CONSTRAINT "contest_participations_contest_id_fkey" FOREIGN KEY ("contest_id") REFERENCES "contests"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "coding_breakdowns" ADD CONSTRAINT "coding_breakdowns_summary_id_fkey" FOREIGN KEY ("summary_id") REFERENCES "coding_day_summaries"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- ---------------------------------------------------------------------------
-- Hand-written constraints Prisma cannot express in schema.prisma.
-- Documented in docs/ARCHITECTURE.md ("Raw SQL added in the initial migration").
-- ---------------------------------------------------------------------------

-- D15: this is deliberately a single-user system. Enforce it in the database
-- rather than trusting application code to never insert a second profile.
ALTER TABLE "profiles"
  ADD CONSTRAINT "profiles_singleton" CHECK ("id" = 1);

-- Sync overlap protection, durable half. The live mutex is a Postgres advisory
-- lock (released automatically if the process dies); this partial unique index
-- is the observable record that guarantees at most one RUNNING job per
-- provider. Prisma has no syntax for a partial index, hence raw SQL.
CREATE UNIQUE INDEX "sync_jobs_one_running_per_provider"
  ON "sync_jobs" ("provider")
  WHERE "status" = 'RUNNING';

-- A coverage gap that ends before it starts is meaningless and would silently
-- corrupt completeness answers (requirement 4).
ALTER TABLE "coverage_gaps"
  ADD CONSTRAINT "coverage_gaps_range_valid" CHECK ("end_date" >= "start_date");

-- Likewise for a provider's synced-history window.
ALTER TABLE "provider_coverage"
  ADD CONSTRAINT "provider_coverage_range_valid"
  CHECK (
    "earliest_synced_date" IS NULL
    OR "latest_synced_date" IS NULL
    OR "latest_synced_date" >= "earliest_synced_date"
  );
