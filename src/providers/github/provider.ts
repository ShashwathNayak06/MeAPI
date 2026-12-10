/**
 * The GitHub provider: six capabilities, each with its own cursor and coverage.
 *
 * Declared in dependency order. `commits` reads the repository list that
 * `repositories` and `contributions` populate, so those run first.
 *
 * Reach beyond owned repositories (explicit Phase 3 requirement): the
 * repository list is NOT assumed to contain every contribution. `contributions`
 * records `commitContributionsByRepository`, which includes repositories the
 * user does not own, and `commits` resolves any of those it has not seen and
 * walks them too. Pull requests and issues use GraphQL search by author, which
 * is repository-agnostic by construction.
 */
import type { Prisma } from "../../generated/prisma/client.ts";
import { sanitizeMetadata } from "../../lib/metadata.ts";
import {
  addLocalDays,
  diffLocalDays,
  localDateToDbDate,
  toLocalDate,
  type LocalDate,
} from "../../lib/time.ts";
import { ProviderError } from "../../sync/backoff.ts";
import type { Limitation } from "../../sync/coverage.ts";
import type {
  CapabilitySync,
  ConfigStatus,
  DataProvider,
  RawBatch,
  SyncContext,
} from "../types.ts";
import { GitHubClient } from "./client.ts";
import {
  GithubUserNotFoundError,
  normalizeCommitBatch,
  normalizeContributionsBatch,
  normalizeIssue,
  normalizeProfile,
  normalizeRepositoryBatch,
  normalizePullRequest,
  issueToEvent,
  pullRequestToEvent,
  type CommitRecord,
  type ContributionsRecords,
  type IssueRecord,
  type ProfileRecord,
  type PullRequestRecord,
  type RepositoryRecord,
} from "./normalize.ts";
import {
  AUTHORED_ISSUES_QUERY,
  AUTHORED_PULL_REQUESTS_QUERY,
  CONTRIBUTIONS_QUERY,
  REPOSITORIES_QUERY,
  VIEWER_PROFILE_QUERY,
} from "./queries.ts";
import {
  ContributionsSchema,
  type ContributionsPayload,
  type RepositoryNode,
  type RestCommit,
  parseIssueNode,
  parsePullRequestNode,
  RepositoriesSchema,
  RestCommitListSchema,
  SearchResultSchema,
  ViewerProfileSchema,
} from "./schemas.ts";

export interface GitHubProviderOptions {
  readonly login: string;
  readonly client: GitHubClient;
  readonly timeZone: string;
  /** Earliest date any backfill reaches for. */
  readonly backfillStartDate?: LocalDate | undefined;
  /** Read-only DB access for capabilities that need the repository list. */
  readonly readRepositories: () => Promise<
    Array<{ externalId: string; nameWithOwner: string; isPrivate: boolean; commitCursor: Date | null }>
  >;
  readonly readContributedRepoNames: () => Promise<string[]>;
  /** Caps commits work in tests and bounded initial syncs. */
  readonly maxRepositoriesForCommits?: number;
  /**
   * Records a caveat about what a capability's coverage really means.
   *
   * Passed in rather than written directly because fetch() runs outside the
   * persist transaction, and because the core engine owns the coverage tables.
   */
  readonly onLimitation?: (capability: string, limitation: Limitation) => Promise<void>;
}

type Tx = Prisma.TransactionClient;

/** GitHub launched in 2008; nothing can predate that. */
const GITHUB_EPOCH: LocalDate = "2008-01-01";

function clampBackfillStart(start: LocalDate | undefined): LocalDate {
  if (start === undefined) return GITHUB_EPOCH;
  return diffLocalDays(GITHUB_EPOCH, start) > 0 ? start : GITHUB_EPOCH;
}

/**
 * Splits a range into windows of at most one year.
 *
 * VERIFIED (F1): GitHub's contributionsCollection rejects from/to more than a
 * year apart, so this is a hard API constraint, not a tuning choice.
 */
export function yearWindows(
  from: LocalDate,
  to: LocalDate,
): Array<{ from: LocalDate; to: LocalDate }> {
  const windows: Array<{ from: LocalDate; to: LocalDate }> = [];
  let cursor = from;
  while (diffLocalDays(cursor, to) > 0) {
    // 364 days keeps the span strictly under one year including leap years.
    const candidateEnd = addLocalDays(cursor, 364);
    // diffLocalDays(a, b) is b - a, so a POSITIVE value means the candidate
    // still falls short of `to` and is therefore the window end. Getting this
    // comparison backwards collapsed a multi-year backfill into one oversized
    // window that GitHub rejects outright.
    const end = diffLocalDays(candidateEnd, to) > 0 ? candidateEnd : to;
    windows.push({ from: cursor, to: end });
    if (end === to) break;
    cursor = addLocalDays(end, 1);
  }
  if (windows.length === 0) windows.push({ from, to });
  return windows;
}

export function createGitHubProvider(options: GitHubProviderOptions): DataProvider {
  const { client, login, timeZone } = options;

  const limit = async (capability: string, limitation: Limitation): Promise<void> => {
    await options.onLimitation?.(capability, limitation);
  };

  /** Turns a saturated search window into a durable coverage limitation. */
  const noteSaturation =
    (capability: string) =>
    (window: { from: LocalDate; to: LocalDate }, count: number): void => {
      void limit(capability, {
        code: "SEARCH_WINDOW_SATURATED",
        detail:
          `GitHub search reported ${count} results for ${window.from}..${window.to} ` +
          `but serves at most 1,000. This window could not be narrowed further, ` +
          `so results for it are incomplete.`,
      });
    };

  // -------------------------------------------------------------------------
  // profile
  // -------------------------------------------------------------------------
  const profileSync: CapabilitySync<ProfileRecord> = {
    capability: "profile",
    // Followers, following and the public repository count are current
    // values with no history endpoint; a series accrues from the daily
    // snapshots this sync writes.
    coverageKind: "SNAPSHOT",
    historyLimitReason: "GitHub exposes only the current profile, with no history.",

    async *fetch(ctx) {
      const raw = await client.graphql<unknown>(VIEWER_PROFILE_QUERY, {}, signalOf(ctx));
      const parsed = ViewerProfileSchema.parse(raw);
      yield {
        capability: "profile",
        items: [normalizeProfile(parsed)],
        pageCursor: null,
        fetchedAt: new Date(),
      };
    },

    normalize(batch, ctx) {
      const snapshot = toLocalDate(batch.fetchedAt, ctx.timeZone);
      return {
        capability: "profile",
        events: [],
        records: batch.items,
        observedRange: { from: snapshot, to: snapshot },
      };
    },

    async persist(batch, tx) {
      const record = (batch.records as ProfileRecord[])[0];
      if (record === undefined) return { created: 0, updated: 0, skipped: 0, failed: 0 };
      const client_ = tx as Tx;

      await client_.integration.update({
        where: { provider: "GITHUB" },
        data: {
          externalUsername: record.login,
          settings: sanitizeMetadata({
            accountCreatedAt: record.accountCreatedAt.toISOString(),
            avatarUrl: record.avatarUrl,
          }).value as Prisma.InputJsonValue,
        },
      });

      // Snapshot counters that GitHub only reports as "current", so they can be
      // trended later (decision D8).
      const today = localDateToDbDate(toLocalDate(new Date(), timeZone));
      for (const [metricKey, value] of [
        ["github.followers.count", record.followers],
        ["github.following.count", record.following],
        ["github.repositories.public_count", record.publicRepositories],
      ] as const) {
        await client_.metricSnapshot.upsert({
          where: {
            metricKey_provider_granularity_periodStart: {
              metricKey,
              provider: "GITHUB",
              granularity: "DAY",
              periodStart: today,
            },
          },
          update: { value },
          create: {
            metricKey,
            provider: "GITHUB",
            granularity: "DAY",
            periodStart: today,
            periodEnd: today,
            value,
          },
        });
      }
      return { created: 0, updated: 1, skipped: 0, failed: 0 };
    },

    nextCursor: () => null,
  };

  // -------------------------------------------------------------------------
  // repositories
  // -------------------------------------------------------------------------
  const repositoriesSync: CapabilitySync<RepositoryNode> = {
    capability: "repositories",
    // The repository list is current state, not a dated event stream: a
    // repository exists now or it does not.
    coverageKind: "SNAPSHOT",
    historyLimitReason:
      "Repository state (stars, forks, languages) is a current snapshot; " +
      "GitHub publishes no historical series for it.",

    async *fetch(ctx) {
      let cursor: string | null = null;
      let page = 0;
      for (;;) {
        page += 1;
        const raw = await client.graphql<unknown>(
          REPOSITORIES_QUERY,
          { cursor },
          signalOf(ctx),
        );
        const parsed = RepositoriesSchema.parse(raw);
        const connection = parsed.viewer.repositories;

        yield {
          capability: "repositories",
          items: connection.nodes,
          pageCursor: connection.pageInfo.endCursor,
          fetchedAt: new Date(),
        };

        if (!connection.pageInfo.hasNextPage || connection.pageInfo.endCursor === null) break;
        cursor = connection.pageInfo.endCursor;
        if (page > 100) break; // safety valve against a pagination loop
      }
    },

    normalize(batch, ctx) {
      return normalizeRepositoryBatch(batch.items, toLocalDate(batch.fetchedAt, ctx.timeZone));
    },

    async persist(batch, tx) {
      const records = batch.records as RepositoryRecord[];
      const client_ = tx as Tx;
      let created = 0;
      let updated = 0;

      for (const record of records) {
        // Keyed on GitHub's node id, so a RENAMED or TRANSFERRED repository
        // updates in place instead of creating a duplicate row. nameWithOwner
        // is also unique, so a rename that collides with a stale row is
        // repaired by clearing the stale name first.
        const existingByName = await client_.githubRepository.findUnique({
          where: { nameWithOwner: record.nameWithOwner },
          select: { id: true, externalId: true },
        });
        if (existingByName !== null && existingByName.externalId !== record.externalId) {
          await client_.githubRepository.update({
            where: { id: existingByName.id },
            data: { nameWithOwner: `${record.nameWithOwner}#stale-${existingByName.externalId}` },
          });
        }

        const data = {
          nameWithOwner: record.nameWithOwner,
          name: record.name,
          ownerLogin: record.ownerLogin,
          isPrivate: record.isPrivate,
          isFork: record.isFork,
          isArchived: record.isArchived,
          description: record.description,
          primaryLanguage: record.primaryLanguage,
          homepageUrl: record.homepageUrl,
          htmlUrl: record.htmlUrl,
          topics: [...record.topics],
          stargazerCount: record.stargazerCount,
          forkCount: record.forkCount,
          watcherCount: record.watcherCount,
          openIssueCount: record.openIssueCount,
          diskUsageKb: record.diskUsageKb,
          defaultBranch: record.defaultBranch,
          repoCreatedAt: record.repoCreatedAt,
          repoUpdatedAt: record.repoUpdatedAt,
          pushedAt: record.pushedAt,
          lastSyncedAt: new Date(),
        };

        // Was this repository already known by its stable node id? That, not
        // the name, decides created vs updated - a rename is an update.
        const existingById = await client_.githubRepository.findUnique({
          where: { externalId: record.externalId },
          select: { id: true },
        });

        const result = await client_.githubRepository.upsert({
          where: { externalId: record.externalId },
          update: data,
          create: { externalId: record.externalId, ...data },
          select: { id: true },
        });

        const repositoryId = result.id;
        if (existingById === null) created += 1;
        else updated += 1;

        // Language bytes are replaced wholesale: a language removed from a
        // repository must disappear, which an upsert-only pass would miss.
        await client_.githubRepositoryLanguage.deleteMany({ where: { repositoryId } });
        if (record.languages.length > 0) {
          await client_.githubRepositoryLanguage.createMany({
            data: record.languages.map((language) => ({
              repositoryId,
              languageName: language.languageName,
              bytes: BigInt(language.bytes),
            })),
            skipDuplicates: true,
          });
        }
      }

      return { created, updated, skipped: 0, failed: 0 };
    },

    nextCursor: () => null,
  };

  // -------------------------------------------------------------------------
  // contributions
  // -------------------------------------------------------------------------
  const contributionsSync: CapabilitySync<ContributionsPayload> = {
    capability: "contributions",
    // GitHub returns one calendar entry per day across the window, so every
    // day is a measurement or an explicit gap - the one kind that may claim
    // the requested window.
    coverageKind: "DAILY_COVERAGE",
    historyLimitReason:
      "GitHub's contributionsCollection accepts at most a one-year range per " +
      "query and reports per-type totals per window, not per day.",

    async *fetch(ctx) {
      const from =
        ctx.mode === "FULL_BACKFILL" || ctx.cursor === null
          ? clampBackfillStart(options.backfillStartDate)
          : // Re-read a week of overlap: the calendar can be revised slightly
            // after the fact, and re-reading is idempotent.
            addLocalDays(ctx.cursor as LocalDate, -7);
      const to = toLocalDate(ctx.window.end, ctx.timeZone);

      for (const window of yearWindows(from, to)) {
        const raw = await client.graphql<unknown>(
          CONTRIBUTIONS_QUERY,
          {
            login,
            from: `${window.from}T00:00:00Z`,
            to: `${window.to}T23:59:59Z`,
          },
          signalOf(ctx),
        );
        const parsed = ContributionsSchema.parse(raw);
        yield {
          capability: "contributions",
          items: [parsed],
          pageCursor: window.to,
          fetchedAt: new Date(),
        };
      }
    },

    normalize(batch) {
      try {
        return normalizeContributionsBatch(batch.items[0] as ContributionsPayload, login);
      } catch (error) {
        if (error instanceof GithubUserNotFoundError) {
          // Misconfiguration, not emptiness. Terminal so it is not retried.
          throw new ProviderError("NOT_FOUND", error.message, { cause: error });
        }
        throw error;
      }
    },

    async persist(batch, tx) {
      const records = (batch.records as ContributionsRecords[])[0];
      if (records === undefined) return { created: 0, updated: 0, skipped: 0, failed: 0 };
      const client_ = tx as Tx;

      // An upsert must not be reported as a create. Postgres exposes the
      // difference through `xmax`: it is 0 for a freshly inserted row and
      // non-zero for one updated by ON CONFLICT. That is one round trip per
      // day AND accurate counts, where upsert()-then-guess is neither.
      //
      // The per-type columns are deliberately absent, so they stay NULL:
      // GitHub does not break the calendar down per day and 0 would be a
      // fabrication (F15 / requirement 3).
      let created = 0;
      let updated = 0;
      for (const day of records.days) {
        const rows = await client_.$queryRaw<Array<{ inserted: boolean }>>`
          INSERT INTO github_contribution_days
            (date, total_contributions, source_window_start, synced_at)
          VALUES (
            ${localDateToDbDate(day.date)}::date,
            ${day.totalContributions},
            ${localDateToDbDate(records.windowTotals.from)}::date,
            now()
          )
          ON CONFLICT (date) DO UPDATE SET
            total_contributions = EXCLUDED.total_contributions,
            source_window_start = EXCLUDED.source_window_start,
            synced_at = now()
          RETURNING (xmax = 0) AS inserted
        `;
        if (rows[0]?.inserted === true) created += 1;
        else updated += 1;
      }

      // Window-level totals, which genuinely are window-level.
      const totals = records.windowTotals;
      for (const [metricKey, value] of [
        ["github.contributions.calendar_total", totals.calendarTotal],
        ["github.contributions.commit_total", totals.commitContributions],
        ["github.contributions.issue_total", totals.issueContributions],
        ["github.contributions.pull_request_total", totals.pullRequestContributions],
        ["github.contributions.review_total", totals.reviewContributions],
        ["github.contributions.restricted_total", totals.restrictedContributions],
      ] as const) {
        await client_.metricSnapshot.upsert({
          where: {
            metricKey_provider_granularity_periodStart: {
              metricKey,
              provider: "GITHUB",
              granularity: "YEAR",
              periodStart: localDateToDbDate(totals.from),
            },
          },
          update: { value, periodEnd: localDateToDbDate(totals.to) },
          create: {
            metricKey,
            provider: "GITHUB",
            granularity: "YEAR",
            periodStart: localDateToDbDate(totals.from),
            periodEnd: localDateToDbDate(totals.to),
            value,
          },
        });
      }

      // GitHub folds private activity into one opaque number rather than
      // itemising it, so the calendar cannot be reconciled against our own
      // per-repository rows. Recorded so the API can say so (F20).
      if (totals.restrictedContributions > 0) {
        await limit("contributions", {
          code: "PRIVATE_ACTIVITY_NOT_ITEMISED",
          detail:
            `GitHub reported ${totals.restrictedContributions} restricted (private) ` +
            `contributions for ${totals.from}..${totals.to} without itemising them. ` +
            `The calendar total therefore includes private activity that cannot be ` +
            `attributed to a repository or a date type.`,
        });
      }

      // The repositories I actually committed to in this window, including
      // ones I do not own. `commits` reads this back.
      await client_.metricSnapshot.upsert({
        where: {
          metricKey_provider_granularity_periodStart: {
            metricKey: "github.contributions.repositories",
            provider: "GITHUB",
            granularity: "YEAR",
            periodStart: localDateToDbDate(totals.from),
          },
        },
        update: {
          value: records.contributedRepositories.length,
          metadata: sanitizeMetadata({
            repositories: records.contributedRepositories.map((repo) => repo.nameWithOwner),
          }).value as Prisma.InputJsonValue,
        },
        create: {
          metricKey: "github.contributions.repositories",
          provider: "GITHUB",
          granularity: "YEAR",
          periodStart: localDateToDbDate(totals.from),
          periodEnd: localDateToDbDate(totals.to),
          value: records.contributedRepositories.length,
          metadata: sanitizeMetadata({
            repositories: records.contributedRepositories.map((repo) => repo.nameWithOwner),
          }).value as Prisma.InputJsonValue,
        },
      });

      return { created, updated, skipped: 0, failed: 0 };
    },

    // The cursor is the last day we actually stored, so an interrupted
    // backfill resumes at the right window.
    nextCursor: (batch, previous) => batch.observedRange?.to ?? previous,
  };

  // -------------------------------------------------------------------------
  // commits
  // -------------------------------------------------------------------------
  const commitsSync: CapabilitySync<RestCommit> = {
    capability: "commits",
    // Itemised commits. Coverage is the range commits were actually observed
    // in, not the range requested.
    coverageKind: "EVENT_HISTORY",
    historyLimitReason:
      "Commits are listed per repository from the default branch unless " +
      "configured otherwise; commits on other branches and in repositories " +
      "not visible to the token are not collected.",

    async *fetch(ctx) {
      const inaccessible: string[] = [];
      const known = await options.readRepositories();
      const byName = new Map(known.map((repo) => [repo.nameWithOwner, repo]));

      // Repositories GitHub says I contributed to but that are not in my own
      // repository list (someone else's project, an org I left, ...).
      const contributed = await options.readContributedRepoNames();
      const externalNames = contributed.filter((name) => !byName.has(name));

      const targets = [...known];
      for (const name of externalNames.slice(0, 50)) {
        const resolved = await resolveRepository(client, name, ctx);
        if (resolved !== null) targets.push(resolved);
      }

      const maxRepos = options.maxRepositoriesForCommits ?? targets.length;
      const backfillFrom = clampBackfillStart(options.backfillStartDate);

      // Declared every run: this is a standing property of how GitHub lists
      // commits, not an incident (F16).
      await limit("commits", {
        code: "DEFAULT_BRANCH_ONLY",
        detail:
          "Commits are listed from each repository's default branch only. " +
          "Work that never reached the default branch is not represented.",
      });

      for (const repo of targets.slice(0, maxRepos)) {
        const since =
          ctx.mode === "FULL_BACKFILL" || repo.commitCursor === null
            ? `${backfillFrom}T00:00:00Z`
            : repo.commitCursor.toISOString();

        try {
          for await (const page of client.restPaginate<unknown>(
            `/repos/${repo.nameWithOwner}/commits`,
            {
              query: {
                // Server-side attribution: GitHub decides which commits are
                // mine, so our records match what GitHub itself shows.
                author: login,
                since,
                until: ctx.window.end.toISOString(),
              },
              ...signalOf(ctx),
            },
          )) {
            const commits = RestCommitListSchema.parse(page.items);
            if (commits.length === 0) continue;
            yield {
              capability: "commits",
              items: commits,
              pageCursor: repo.nameWithOwner,
              fetchedAt: new Date(),
              // Which repository this page belongs to. The commit payload
              // itself does not say, and normalize() needs it for identity
              // and for the private-repo flag.
              meta: { repo },
            };
          }
        } catch (error) {
          // A deleted, transferred or newly-private repository 404s forever,
          // and an empty repository 409s forever. Both are per-repository
          // facts: skip this one, keep going. Aborting the whole capability
          // for either would mean one empty repo blocks every other.
          if (
            error instanceof ProviderError &&
            (error.kind === "NOT_FOUND" || error.kind === "RESOURCE_EMPTY")
          ) {
            ctx.logger.warn("commits", `skipping repository (${error.kind})`, {
              repository: repo.nameWithOwner,
            });
            // An empty repository is not missing data - there is nothing to
            // miss. An inaccessible one genuinely narrows coverage, so only
            // that case becomes a limitation.
            if (error.kind !== "RESOURCE_EMPTY") {
              inaccessible.push(repo.nameWithOwner);
            }
            continue;
          }
          throw error;
        }
      }

      if (inaccessible.length > 0) {
        await limit("commits", {
          code: "REPOSITORY_INACCESSIBLE",
          detail:
            `${inaccessible.length} repositor${inaccessible.length === 1 ? "y was" : "ies were"} ` +
            `not readable with this token (deleted, transferred, or permission removed), ` +
            `so any commits in them are absent from this coverage window.`,
        });
      }
    },

    normalize(batch, ctx) {
      const repo = batch.meta?.["repo"] as
        | { externalId: string; nameWithOwner: string; isPrivate: boolean }
        | undefined;
      if (repo === undefined) {
        throw new ProviderError("UNKNOWN", "commit batch is missing its repository context");
      }
      return normalizeCommitBatch(batch.items, repo, ctx.timeZone);
    },

    async persist(batch, tx) {
      const records = batch.records as CommitRecord[];
      const client_ = tx as Tx;
      if (records.length === 0) return { created: 0, updated: 0, skipped: 0, failed: 0 };

      const repoExternalId = records[0]?.repositoryExternalId;
      if (repoExternalId === undefined) return { created: 0, updated: 0, skipped: 0, failed: 0 };

      const repository = await client_.githubRepository.findUnique({
        where: { externalId: repoExternalId },
        select: { id: true },
      });
      if (repository === null) return { created: 0, updated: 0, skipped: records.length, failed: 0 };

      // createMany + skipDuplicates against the (repository_id, sha) unique
      // constraint is what makes re-syncing idempotent AND silently
      // deduplicates a commit seen on two branches.
      const result = await client_.githubCommit.createMany({
        data: records.map((record) => ({
          repositoryId: repository.id,
          sha: record.sha,
          messageHeadline: record.messageHeadline,
          committedAt: record.committedAt,
          authoredAt: record.authoredAt,
          localDate: localDateToDbDate(record.localDate),
          additions: record.additions,
          deletions: record.deletions,
          parentCount: record.parentCount,
          isMergeCommit: record.isMergeCommit,
          authorLogin: record.authorLogin,
          authorEmailHash: record.authorEmailHash,
          htmlUrl: record.htmlUrl,
        })),
        skipDuplicates: true,
      });

      // Advance the per-repository watermark to the newest commit we stored.
      const newest = records.reduce<Date | null>((latest, record) => {
        const at = record.committedAt;
        return latest === null || at > latest ? at : latest;
      }, null);
      if (newest !== null) {
        await client_.githubRepository.update({
          where: { id: repository.id },
          data: { commitCursor: newest },
        });
      }

      return {
        created: result.count,
        updated: 0,
        // createMany+skipDuplicates returns only the insert count, so the
        // remainder were already present - genuinely skipped, not updated.
        skipped: records.length - result.count,
        failed: 0,
      };
    },

    nextCursor: (_batch, previous) => previous,
  };

  // -------------------------------------------------------------------------
  // pull_requests and issues
  // -------------------------------------------------------------------------
  const pullRequestsSync: CapabilitySync<unknown> = {
    capability: "pull_requests",
    // Itemised pull requests.
    coverageKind: "EVENT_HISTORY",
    historyLimitReason:
      "GitHub search returns at most 1,000 results per query, so history is " +
      "fetched in yearly slices; a saturated slice is recorded as a gap.",

    async *fetch(ctx) {
      yield* searchByAuthor(
        client,
        login,
        "pr",
        AUTHORED_PULL_REQUESTS_QUERY,
        ctx,
        options.backfillStartDate,
        "pull_requests",
        noteSaturation("pull_requests"),
      );
    },

    normalize(batch, ctx) {
      const nodes = (batch.items as unknown[])
        .map(parsePullRequestNode)
        .filter((node): node is NonNullable<typeof node> => node !== null);
      const records = nodes.map((node) => normalizePullRequest(node, ctx.timeZone));
      const dates = records.map((record) => record.localDate).sort();
      return {
        capability: "pull_requests",
        events: records.map(pullRequestToEvent),
        records,
        observedRange:
          dates.length === 0
            ? null
            : { from: dates[0] as LocalDate, to: dates[dates.length - 1] as LocalDate },
      };
    },

    async persist(batch, tx) {
      const records = batch.records as PullRequestRecord[];
      const client_ = tx as Tx;
      let created = 0;
      let updated = 0;

      for (const record of records) {
        const repository = await client_.githubRepository.findUnique({
          where: { nameWithOwner: record.repoNameWithOwner },
          select: { id: true },
        });
        const data = {
          repositoryId: repository?.id ?? null,
          repoNameWithOwner: record.repoNameWithOwner,
          number: record.number,
          title: record.title,
          state: record.state,
          isDraft: record.isDraft,
          merged: record.merged,
          additions: record.additions,
          deletions: record.deletions,
          changedFiles: record.changedFiles,
          commentCount: record.commentCount,
          openedAt: record.openedAt,
          closedAt: record.closedAt,
          mergedAt: record.mergedAt,
          localDate: localDateToDbDate(record.localDate),
          htmlUrl: record.htmlUrl,
          isPrivateRepo: record.isPrivateRepo,
        };
        const before = await client_.githubPullRequest.findUnique({
          where: { externalId: record.externalId },
          select: { id: true },
        });
        await client_.githubPullRequest.upsert({
          where: { externalId: record.externalId },
          update: data,
          create: { externalId: record.externalId, ...data },
        });
        if (before === null) created += 1;
        else updated += 1;
      }
      return { created, updated, skipped: 0, failed: 0 };
    },

    nextCursor: (batch, previous) => batch.observedRange?.to ?? previous,
  };

  const issuesSync: CapabilitySync<unknown> = {
    capability: "issues",
    // Itemised issues.
    coverageKind: "EVENT_HISTORY",
    historyLimitReason: pullRequestsSync.historyLimitReason,

    async *fetch(ctx) {
      yield* searchByAuthor(
        client,
        login,
        "issue",
        AUTHORED_ISSUES_QUERY,
        ctx,
        options.backfillStartDate,
        "issues",
        noteSaturation("issues"),
      );
    },

    normalize(batch, ctx) {
      const nodes = (batch.items as unknown[])
        .map(parseIssueNode)
        .filter((node): node is NonNullable<typeof node> => node !== null);
      const records = nodes.map((node) => normalizeIssue(node, ctx.timeZone));
      const dates = records.map((record) => record.localDate).sort();
      return {
        capability: "issues",
        events: records.map(issueToEvent),
        records,
        observedRange:
          dates.length === 0
            ? null
            : { from: dates[0] as LocalDate, to: dates[dates.length - 1] as LocalDate },
      };
    },

    async persist(batch, tx) {
      const records = batch.records as IssueRecord[];
      const client_ = tx as Tx;
      let created = 0;
      let updated = 0;

      for (const record of records) {
        const repository = await client_.githubRepository.findUnique({
          where: { nameWithOwner: record.repoNameWithOwner },
          select: { id: true },
        });
        const data = {
          repositoryId: repository?.id ?? null,
          repoNameWithOwner: record.repoNameWithOwner,
          number: record.number,
          title: record.title,
          state: record.state,
          commentCount: record.commentCount,
          openedAt: record.openedAt,
          closedAt: record.closedAt,
          localDate: localDateToDbDate(record.localDate),
          htmlUrl: record.htmlUrl,
          isPrivateRepo: record.isPrivateRepo,
        };
        const before = await client_.githubIssue.findUnique({
          where: { externalId: record.externalId },
          select: { id: true },
        });
        await client_.githubIssue.upsert({
          where: { externalId: record.externalId },
          update: data,
          create: { externalId: record.externalId, ...data },
        });
        if (before === null) created += 1;
        else updated += 1;
      }
      return { created, updated, skipped: 0, failed: 0 };
    },

    nextCursor: (batch, previous) => batch.observedRange?.to ?? previous,
  };

  return {
    key: "GITHUB",
    displayName: "GitHub",
    checkConfig: (env): ConfigStatus => checkGitHubConfig(env),
    // Order matters: commits needs the repository list.
    syncs: [
      profileSync,
      repositoriesSync,
      contributionsSync,
      commitsSync,
      pullRequestsSync,
      issuesSync,
    ] as never,
  };
}

export function checkGitHubConfig(env: Record<string, string | undefined>): ConfigStatus {
  const missing: string[] = [];
  if (env["GITHUB_USERNAME"] === undefined || env["GITHUB_USERNAME"] === "") {
    missing.push("GITHUB_USERNAME");
  }
  if (env["GITHUB_TOKEN"] === undefined || env["GITHUB_TOKEN"] === "") {
    missing.push("GITHUB_TOKEN");
  }
  return {
    configured: missing.length === 0,
    missing,
    ...(missing.length > 0
      ? {
          reason:
            "Set GITHUB_USERNAME and GITHUB_TOKEN in .env. The token needs " +
            "Metadata: read, Contents: read, Pull requests: read and Issues: read.",
        }
      : {}),
  };
}

/** Resolves a repository we have never seen, by name, via REST. */
async function resolveRepository(
  client: GitHubClient,
  nameWithOwner: string,
  ctx: SyncContext,
): Promise<{
  externalId: string;
  nameWithOwner: string;
  isPrivate: boolean;
  commitCursor: Date | null;
} | null> {
  try {
    const response = await client.rest<{
      node_id: string;
      full_name: string;
      private: boolean;
    }>(`/repos/${nameWithOwner}`, signalOf(ctx));
    return {
      externalId: response.data.node_id,
      nameWithOwner: response.data.full_name,
      isPrivate: response.data.private,
      commitCursor: null,
    };
  } catch (error) {
    if (
      error instanceof ProviderError &&
      (error.kind === "NOT_FOUND" || error.kind === "FORBIDDEN" || error.kind === "RESOURCE_EMPTY")
    ) {
      ctx.logger.warn("commits", "contributed repository is not accessible", { nameWithOwner });
      return null;
    }
    throw error;
  }
}

/**
 * Walks GraphQL search in yearly slices.
 *
 * Search caps at 1,000 results per query, so a single `author:me` query would
 * silently truncate a long history. Slicing by year keeps each query well
 * under the cap, and a slice that still saturates is logged so the gap is
 * visible rather than invisible.
 */
async function* searchByAuthor(
  client: GitHubClient,
  login: string,
  type: "pr" | "issue",
  query: string,
  ctx: SyncContext,
  backfillStartDate: LocalDate | undefined,
  capability: string,
  onSaturated: (window: { from: LocalDate; to: LocalDate }, count: number) => void,
): AsyncGenerator<RawBatch<unknown>> {
  const from =
    ctx.mode === "FULL_BACKFILL" || ctx.cursor === null
      ? clampBackfillStart(backfillStartDate)
      : addLocalDays(ctx.cursor as LocalDate, -3);
  const to = toLocalDate(ctx.window.end, ctx.timeZone);

  for (const window of yearWindows(from, to)) {
    yield* searchWindow(client, login, type, query, ctx, capability, window, 0, onSaturated);
  }
}

/** Below this the window cannot be narrowed further: one calendar day. */
const MIN_SEARCH_WINDOW_DAYS = 0;
/** Stops a pathological split from recursing without bound. */
const MAX_SEARCH_SPLIT_DEPTH = 12;

/**
 * Fetches one search window, splitting it in half when GitHub reports more
 * results than it will actually serve.
 *
 * VERIFIED (F17): search returns at most 1,000 results per query, regardless of
 * pagination. A window reporting `issueCount >= 1000` is therefore silently
 * truncated, and the fix is to ask for narrower windows rather than more pages.
 *
 * Termination is guaranteed three ways: the window halves each level, recursion
 * stops at a single day, and depth is capped. If a single DAY still saturates -
 * 1,000+ items authored in 24 hours - the data genuinely cannot be enumerated
 * through this endpoint, so the loss is recorded as a limitation rather than
 * being hidden behind an apparently successful sync.
 */
async function* searchWindow(
  client: GitHubClient,
  login: string,
  type: "pr" | "issue",
  query: string,
  ctx: SyncContext,
  capability: string,
  window: { from: LocalDate; to: LocalDate },
  depth: number,
  onSaturated: (window: { from: LocalDate; to: LocalDate }, count: number) => void,
): AsyncGenerator<RawBatch<unknown>> {
  const q = `author:${login} type:${type} created:${window.from}..${window.to}`;
  const spanDays = diffLocalDays(window.from, window.to);

  // One probe request tells us whether this window is servable in full.
  const probeRaw = await client.graphql<unknown>(query, { q, cursor: null }, signalOf(ctx));
  const probe = SearchResultSchema.parse(probeRaw);

  if (probe.search.issueCount >= 1000) {
    if (spanDays > MIN_SEARCH_WINDOW_DAYS && depth < MAX_SEARCH_SPLIT_DEPTH) {
      const midpoint = addLocalDays(window.from, Math.floor(spanDays / 2));
      ctx.logger.info(capability, "splitting saturated search window", {
        window: `${window.from}..${window.to}`,
        issueCount: probe.search.issueCount,
        depth,
      });
      yield* searchWindow(
        client, login, type, query, ctx, capability,
        { from: window.from, to: midpoint }, depth + 1, onSaturated,
      );
      yield* searchWindow(
        client, login, type, query, ctx, capability,
        { from: addLocalDays(midpoint, 1), to: window.to }, depth + 1, onSaturated,
      );
      return;
    }

    // Cannot narrow further: report the gap instead of pretending success.
    ctx.logger.warn(capability, "search window saturated at minimum width; data is truncated", {
      window: `${window.from}..${window.to}`,
      issueCount: probe.search.issueCount,
      spanDays,
      depth,
    });
    onSaturated(window, probe.search.issueCount);
  }

  // Serve the probe page, then follow the cursor.
  yield {
    capability,
    items: probe.search.nodes,
    pageCursor: probe.search.pageInfo.endCursor,
    fetchedAt: new Date(),
  };

  let cursor = probe.search.pageInfo.endCursor;
  let hasNext = probe.search.pageInfo.hasNextPage;
  let pages = 1;

  while (hasNext && cursor !== null && pages <= 25) {
    pages += 1;
    const raw = await client.graphql<unknown>(query, { q, cursor }, signalOf(ctx));
    const parsed = SearchResultSchema.parse(raw);
    yield {
      capability,
      items: parsed.search.nodes,
      pageCursor: parsed.search.pageInfo.endCursor,
      fetchedAt: new Date(),
    };
    cursor = parsed.search.pageInfo.endCursor;
    hasNext = parsed.search.pageInfo.hasNextPage;
  }
}

function signalOf(ctx: SyncContext): { signal?: AbortSignal } {
  return ctx.signal === undefined ? {} : { signal: ctx.signal };
}
