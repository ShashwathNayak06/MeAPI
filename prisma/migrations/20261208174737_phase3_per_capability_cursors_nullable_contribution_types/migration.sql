-- AlterTable
ALTER TABLE "github_contribution_days" ALTER COLUMN "commit_contributions" DROP NOT NULL,
ALTER COLUMN "commit_contributions" DROP DEFAULT,
ALTER COLUMN "issue_contributions" DROP NOT NULL,
ALTER COLUMN "issue_contributions" DROP DEFAULT,
ALTER COLUMN "pull_request_contributions" DROP NOT NULL,
ALTER COLUMN "pull_request_contributions" DROP DEFAULT,
ALTER COLUMN "pull_request_review_contributions" DROP NOT NULL,
ALTER COLUMN "pull_request_review_contributions" DROP DEFAULT,
ALTER COLUMN "restricted_contributions" DROP NOT NULL,
ALTER COLUMN "restricted_contributions" DROP DEFAULT;

-- AlterTable
ALTER TABLE "provider_coverage" ADD COLUMN     "cursor" TEXT,
ADD COLUMN     "cursor_updated_at" TIMESTAMPTZ(3);
