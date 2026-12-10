/**
 * Pure normalisation: parsed GitHub payload in, domain records out.
 *
 * No network, no clock, no database. Every function here is driven from
 * recorded fixtures in tests, which is the only way the mapping of GitHub's
 * shapes onto ours stays verifiable.
 *
 * ---------------------------------------------------------------------------
 * COMMIT ATTRIBUTION (explicit Phase 3 requirement)
 * ---------------------------------------------------------------------------
 * A commit is "mine" when GitHub resolves its author to my account. We rely on
 * GitHub's own resolution by passing `?author=<login>` to the REST list
 * endpoint, so attribution matches what GitHub itself shows. Consequences,
 * stated rather than hidden:
 *
 *   - `author` != `committer`. A rebased or merged-by-someone-else commit has
 *     my author identity and another committer. We store `authorLogin` and
 *     attribute by author.
 *   - Commits authored with an email not linked to my account are invisible to
 *     this filter. They exist in the repository but GitHub does not attribute
 *     them to me, and we do not either - inventing attribution would be worse.
 *   - A commit's DATE for activity purposes is its **author date** (when the
 *     work was written), falling back to the committer date. A rebase rewrites
 *     the committer date but preserves the author date, so author date is the
 *     stabler answer for "when did I do this".
 *
 * ---------------------------------------------------------------------------
 * THREE DIFFERENT NUMBERS (explicit Phase 3 requirement)
 * ---------------------------------------------------------------------------
 *   1. `github_commits` rows      - commit objects we fetched and can list.
 *   2. contribution calendar      - GitHub's own per-day contribution count,
 *                                   including issues/PRs/reviews and private
 *                                   activity we cannot itemise.
 *   3. push events                - not collected. GitHub's Events API retains
 *                                   ~90 days and ~300 events and is documented
 *                                   as unsuitable for data integrity, so
 *                                   storing it would create a metric that can
 *                                   never be backfilled or trusted.
 *
 * These are never derived from one another. Activity events are emitted ONLY
 * from commits, PRs and issues - never from the calendar, which would
 * double-count the same work.
 */
import { createHash } from "node:crypto";
import { toLocalDate, type LocalDate } from "../../lib/time.ts";
import type { NormalizedBatch, NormalizedEvent } from "../types.ts";
import type {
  ContributionsPayload,
  PullRequestNodeSchema,
  RepositoryNode,
  RestCommit,
  ViewerProfilePayload,
} from "./schemas.ts";
import type { z } from "zod";

export const GITHUB_DOMAIN = "SOFTWARE_DEVELOPMENT";

/** Keeps a commit message body out of the database (bodies carry secrets). */
export function messageHeadline(message: string, maxLength = 500): string {
  const firstLine = message.split("\n", 1)[0] ?? "";
  return firstLine.length > maxLength ? `${firstLine.slice(0, maxLength)}...` : firstLine;
}

/** Author emails are personal data; only a digest is stored. */
export function hashEmail(email: string | null | undefined): string | null {
  if (email === null || email === undefined || email.trim() === "") return null;
  return createHash("sha256").update(email.trim().toLowerCase(), "utf8").digest("hex");
}

// ---------------------------------------------------------------------------
// Profile
// ---------------------------------------------------------------------------

export interface ProfileRecord {
  readonly login: string;
  readonly name: string | null;
  readonly bio: string | null;
  readonly company: string | null;
  readonly location: string | null;
  readonly websiteUrl: string | null;
  readonly avatarUrl: string;
  readonly accountCreatedAt: Date;
  readonly followers: number;
  readonly following: number;
  readonly publicRepositories: number;
}

export function normalizeProfile(payload: ViewerProfilePayload): ProfileRecord {
  const viewer = payload.viewer;
  return {
    login: viewer.login,
    name: viewer.name,
    bio: viewer.bio,
    company: viewer.company,
    location: viewer.location,
    websiteUrl: viewer.websiteUrl,
    avatarUrl: viewer.avatarUrl,
    accountCreatedAt: new Date(viewer.createdAt),
    followers: viewer.followers.totalCount,
    following: viewer.following.totalCount,
    publicRepositories: viewer.repositories.totalCount,
  };
}

// ---------------------------------------------------------------------------
// Repositories
// ---------------------------------------------------------------------------

export interface RepositoryLanguageRecord {
  readonly languageName: string;
  readonly bytes: number;
}

export interface RepositoryRecord {
  readonly externalId: string;
  readonly nameWithOwner: string;
  readonly name: string;
  readonly ownerLogin: string;
  readonly isPrivate: boolean;
  readonly isFork: boolean;
  readonly isArchived: boolean;
  readonly description: string | null;
  readonly primaryLanguage: string | null;
  readonly homepageUrl: string | null;
  readonly htmlUrl: string;
  readonly topics: readonly string[];
  readonly stargazerCount: number;
  readonly forkCount: number;
  readonly watcherCount: number;
  readonly openIssueCount: number;
  readonly diskUsageKb: number;
  readonly defaultBranch: string | null;
  readonly repoCreatedAt: Date;
  readonly repoUpdatedAt: Date;
  readonly pushedAt: Date | null;
  readonly languages: readonly RepositoryLanguageRecord[];
}

export function normalizeRepository(node: RepositoryNode): RepositoryRecord {
  return {
    // GitHub's node id survives renames and transfers, which nameWithOwner
    // does not - that is why it is the identity key.
    externalId: node.id,
    nameWithOwner: node.nameWithOwner,
    name: node.name,
    ownerLogin: node.owner.login,
    isPrivate: node.isPrivate,
    isFork: node.isFork,
    isArchived: node.isArchived,
    description: node.description,
    primaryLanguage: node.primaryLanguage?.name ?? null,
    homepageUrl: node.homepageUrl,
    htmlUrl: node.url,
    topics: node.repositoryTopics.nodes.map((entry) => entry.topic.name),
    stargazerCount: node.stargazerCount,
    forkCount: node.forkCount,
    watcherCount: node.watchers.totalCount,
    openIssueCount: node.issues.totalCount,
    diskUsageKb: node.diskUsage ?? 0,
    defaultBranch: node.defaultBranchRef?.name ?? null,
    repoCreatedAt: new Date(node.createdAt),
    repoUpdatedAt: new Date(node.updatedAt),
    pushedAt: node.pushedAt === null ? null : new Date(node.pushedAt),
    languages: node.languages.edges.map((edge) => ({
      languageName: edge.node.name,
      bytes: edge.size,
    })),
  };
}

/**
 * Repository state is a SNAPSHOT, not a time series: stars and forks have no
 * per-day history available. Coverage is therefore recorded as "we hold a
 * snapshot as of today" rather than a historical range we do not have.
 */
export function normalizeRepositoryBatch(
  nodes: readonly RepositoryNode[],
  snapshotDate: LocalDate,
): NormalizedBatch {
  return {
    capability: "repositories",
    events: [],
    records: nodes.map(normalizeRepository),
    observedRange: { from: snapshotDate, to: snapshotDate },
  };
}

// ---------------------------------------------------------------------------
// Contributions
// ---------------------------------------------------------------------------

export interface ContributionDayRecord {
  readonly date: LocalDate;
  readonly totalContributions: number;
}

export interface ContributionWindowTotals {
  readonly from: LocalDate;
  readonly to: LocalDate;
  readonly commitContributions: number;
  readonly issueContributions: number;
  readonly pullRequestContributions: number;
  readonly reviewContributions: number;
  readonly restrictedContributions: number;
  readonly calendarTotal: number;
}

export interface ContributedRepository {
  readonly nameWithOwner: string;
  readonly isPrivate: boolean;
  readonly commitContributions: number;
}

export interface ContributionsRecords {
  readonly days: readonly ContributionDayRecord[];
  readonly windowTotals: ContributionWindowTotals;
  /**
   * Repositories GitHub says I committed to in this window - including ones I
   * do not own. This is what stops "my repositories" from being mistaken for
   * "everywhere I contributed".
   */
  readonly contributedRepositories: readonly ContributedRepository[];
}

export class GithubUserNotFoundError extends Error {
  constructor(login: string) {
    super(
      `GitHub returned no user for login "${login}". This is a configuration ` +
        `problem, not zero activity.`,
    );
    this.name = "GithubUserNotFoundError";
  }
}

export function normalizeContributions(
  payload: ContributionsPayload,
  login: string,
): ContributionsRecords {
  // A null user must never be flattened into "no contributions" - that is the
  // exact failure mode requirement 3 forbids.
  if (payload.user === null) throw new GithubUserNotFoundError(login);

  const collection = payload.user.contributionsCollection;
  const days: ContributionDayRecord[] = [];
  for (const week of collection.contributionCalendar.weeks) {
    for (const day of week.contributionDays) {
      days.push({
        // GitHub's calendar date is already a plain date in the user's own
        // contribution timezone. It is stored as given, NOT re-derived from an
        // instant, because re-deriving would shift days.
        date: day.date as LocalDate,
        totalContributions: day.contributionCount,
      });
    }
  }

  const from = (days[0]?.date ?? collection.startedAt.slice(0, 10)) as LocalDate;
  const to = (days[days.length - 1]?.date ?? collection.endedAt.slice(0, 10)) as LocalDate;

  return {
    days,
    windowTotals: {
      from,
      to,
      commitContributions: collection.totalCommitContributions,
      issueContributions: collection.totalIssueContributions,
      pullRequestContributions: collection.totalPullRequestContributions,
      reviewContributions: collection.totalPullRequestReviewContributions,
      restrictedContributions: collection.restrictedContributionsCount,
      calendarTotal: collection.contributionCalendar.totalContributions,
    },
    contributedRepositories: collection.commitContributionsByRepository.map((entry) => ({
      nameWithOwner: entry.repository.nameWithOwner,
      isPrivate: entry.repository.isPrivate,
      commitContributions: entry.contributions.totalCount,
    })),
  };
}

export function normalizeContributionsBatch(
  payload: ContributionsPayload,
  login: string,
): NormalizedBatch {
  const records = normalizeContributions(payload, login);
  return {
    capability: "contributions",
    // Deliberately empty: emitting activity events from the calendar as well
    // as from commits would double-count the same work.
    events: [],
    records: [records],
    observedRange: { from: records.windowTotals.from, to: records.windowTotals.to },
  };
}

// ---------------------------------------------------------------------------
// Commits
// ---------------------------------------------------------------------------

export interface CommitRecord {
  readonly sha: string;
  readonly repositoryExternalId: string;
  readonly repoNameWithOwner: string;
  readonly messageHeadline: string;
  readonly committedAt: Date;
  readonly authoredAt: Date | null;
  readonly localDate: LocalDate;
  readonly additions: number | null;
  readonly deletions: number | null;
  readonly parentCount: number;
  readonly isMergeCommit: boolean;
  readonly authorLogin: string | null;
  readonly authorEmailHash: string | null;
  readonly htmlUrl: string;
  readonly isPrivateRepo: boolean;
}

export function normalizeCommit(
  commit: RestCommit,
  repo: { externalId: string; nameWithOwner: string; isPrivate: boolean },
  timeZone: string,
): CommitRecord {
  const authoredAt =
    commit.commit.author?.date != null ? new Date(commit.commit.author.date) : null;
  const committedAt =
    commit.commit.committer?.date != null
      ? new Date(commit.commit.committer.date)
      : (authoredAt ?? new Date(0));

  // Author date is the stabler "when did I do this" - a rebase rewrites the
  // committer date but preserves it.
  const effectiveDate = authoredAt ?? committedAt;

  return {
    sha: commit.sha,
    repositoryExternalId: repo.externalId,
    repoNameWithOwner: repo.nameWithOwner,
    messageHeadline: messageHeadline(commit.commit.message),
    committedAt,
    authoredAt,
    localDate: toLocalDate(effectiveDate, timeZone),
    additions: commit.stats?.additions ?? null,
    deletions: commit.stats?.deletions ?? null,
    parentCount: commit.parents.length,
    // More than one parent is a merge: it authors no new work, so metrics can
    // exclude it (see METRICS.md github.commits.count).
    isMergeCommit: commit.parents.length > 1,
    authorLogin: commit.author?.login ?? null,
    authorEmailHash: hashEmail(commit.commit.author?.email),
    htmlUrl: commit.html_url,
    isPrivateRepo: repo.isPrivate,
  };
}

export function commitToEvent(record: CommitRecord): NormalizedEvent {
  return {
    domain: GITHUB_DOMAIN,
    // The commit's own committedDate.
    timestampPrecision: "EXACT",
    provenance: "PROVIDER_EVENT",
    sourceTable: "github_commits",
    type: "commit",
    // Unique per repository, not globally: forks legitimately share SHAs.
    externalRef: `${record.repoNameWithOwner}@${record.sha}`,
    occurredAt: record.authoredAt ?? record.committedAt,
    localDate: record.localDate,
    title: record.messageHeadline,
    url: record.htmlUrl,
    quantity: 1,
    unit: "count",
    isPrivate: record.isPrivateRepo,
    providerMetadata: {
      sha: record.sha,
      repository: record.repoNameWithOwner,
      isMergeCommit: record.isMergeCommit,
    },
  };
}

export function normalizeCommitBatch(
  commits: readonly RestCommit[],
  repo: { externalId: string; nameWithOwner: string; isPrivate: boolean },
  timeZone: string,
): NormalizedBatch {
  const records = commits.map((commit) => normalizeCommit(commit, repo, timeZone));
  const dates = records.map((record) => record.localDate).sort();

  return {
    capability: "commits",
    events: records.map(commitToEvent),
    records,
    observedRange:
      dates.length === 0
        ? null
        : { from: dates[0] as LocalDate, to: dates[dates.length - 1] as LocalDate },
  };
}

// ---------------------------------------------------------------------------
// Pull requests and issues
// ---------------------------------------------------------------------------

export interface PullRequestRecord {
  readonly externalId: string;
  readonly repoNameWithOwner: string;
  readonly number: number;
  readonly title: string;
  readonly state: "OPEN" | "CLOSED" | "MERGED";
  readonly isDraft: boolean;
  readonly merged: boolean;
  readonly additions: number;
  readonly deletions: number;
  readonly changedFiles: number;
  readonly commentCount: number;
  readonly openedAt: Date;
  readonly closedAt: Date | null;
  readonly mergedAt: Date | null;
  readonly localDate: LocalDate;
  readonly htmlUrl: string;
  readonly isPrivateRepo: boolean;
}

export function normalizePullRequest(
  node: z.infer<typeof PullRequestNodeSchema>,
  timeZone: string,
): PullRequestRecord {
  const openedAt = new Date(node.createdAt);
  return {
    externalId: node.id,
    repoNameWithOwner: node.repository.nameWithOwner,
    number: node.number,
    title: node.title,
    state: node.state,
    isDraft: node.isDraft,
    merged: node.merged,
    additions: node.additions,
    deletions: node.deletions,
    changedFiles: node.changedFiles,
    commentCount: node.comments.totalCount,
    openedAt,
    closedAt: node.closedAt === null ? null : new Date(node.closedAt),
    mergedAt: node.mergedAt === null ? null : new Date(node.mergedAt),
    localDate: toLocalDate(openedAt, timeZone),
    htmlUrl: node.url,
    isPrivateRepo: node.repository.isPrivate,
  };
}

export function pullRequestToEvent(record: PullRequestRecord): NormalizedEvent {
  return {
    domain: GITHUB_DOMAIN,
    // The pull request's createdAt.
    timestampPrecision: "EXACT",
    provenance: "PROVIDER_EVENT",
    sourceTable: "github_pull_requests",
    type: "pull_request",
    externalRef: record.externalId,
    occurredAt: record.openedAt,
    localDate: record.localDate,
    title: record.title,
    url: record.htmlUrl,
    quantity: 1,
    unit: "count",
    isPrivate: record.isPrivateRepo,
    providerMetadata: {
      repository: record.repoNameWithOwner,
      number: record.number,
      state: record.state,
      merged: record.merged,
    },
  };
}

export interface IssueRecord {
  readonly externalId: string;
  readonly repoNameWithOwner: string;
  readonly number: number;
  readonly title: string;
  readonly state: "OPEN" | "CLOSED";
  readonly commentCount: number;
  readonly openedAt: Date;
  readonly closedAt: Date | null;
  readonly localDate: LocalDate;
  readonly htmlUrl: string;
  readonly isPrivateRepo: boolean;
}

export function normalizeIssue(
  node: { id: string; number: number; title: string; state: "OPEN" | "CLOSED"; createdAt: string; closedAt: string | null; url: string; comments: { totalCount: number }; repository: { nameWithOwner: string; isPrivate: boolean } },
  timeZone: string,
): IssueRecord {
  const openedAt = new Date(node.createdAt);
  return {
    externalId: node.id,
    repoNameWithOwner: node.repository.nameWithOwner,
    number: node.number,
    title: node.title,
    state: node.state,
    commentCount: node.comments.totalCount,
    openedAt,
    closedAt: node.closedAt === null ? null : new Date(node.closedAt),
    localDate: toLocalDate(openedAt, timeZone),
    htmlUrl: node.url,
    isPrivateRepo: node.repository.isPrivate,
  };
}

export function issueToEvent(record: IssueRecord): NormalizedEvent {
  return {
    domain: GITHUB_DOMAIN,
    // The issue's createdAt.
    timestampPrecision: "EXACT",
    provenance: "PROVIDER_EVENT",
    sourceTable: "github_issues",
    type: "issue",
    externalRef: record.externalId,
    occurredAt: record.openedAt,
    localDate: record.localDate,
    title: record.title,
    url: record.htmlUrl,
    quantity: 1,
    unit: "count",
    isPrivate: record.isPrivateRepo,
    providerMetadata: {
      repository: record.repoNameWithOwner,
      number: record.number,
      state: record.state,
    },
  };
}
