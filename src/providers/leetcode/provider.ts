/**
 * The LeetCode provider: four capabilities on the shared sync engine.
 *
 * Public profile data only, no session cookie, no bot-protection workarounds.
 *
 * The capability that needs the most care is `recent_submissions`. LeetCode
 * serves at most 20 accepted submissions with no cursor, offset or date filter
 * (verified cap, F25), so it is an observation WINDOW, not a history:
 *   - it declares `coverageKind: "EVENT_HISTORY"`, so a successful run never
 *     claims coverage over a range it could not see
 *   - it records a RECENT_ONLY_NO_BACKFILL limitation permanently
 *   - when the window comes back full AND every entry is new to us, submissions
 *     may have been missed between syncs, and that records a coverage GAP
 */
import type { Prisma } from "../../generated/prisma/client.ts";
import { sanitizeMetadata } from "../../lib/metadata.ts";
import { localDateToDbDate, toLocalDate, type LocalDate } from "../../lib/time.ts";
import type { Limitation } from "../../sync/coverage.ts";
import type {
  CapabilitySync,
  ConfigStatus,
  DataProvider,
  SyncContext,
} from "../types.ts";
import { LeetCodeClient } from "./client.ts";
import {
  lifetimeAcceptanceRate,
  LeetCodeUserNotFoundError,
  mapDifficulty,
  normalizeContestsBatch,
  normalizeProfile,
  normalizeRecentSubmissionsBatch,
  normalizeTopics,
  type LcContestsRecords,
  type LcProfileRecord,
  type LcSubmissionRecord,
  type LcTopicRecord,
} from "./normalize.ts";
import {
  CONTESTS_QUERY,
  PROBLEM_QUERY,
  PROFILE_QUERY,
  RECENT_SUBMISSIONS_QUERY,
  TOPICS_QUERY,
} from "./queries.ts";
import {
  LcContestsSchema,
  LcProblemSchema,
  LcProfileSchema,
  LcRecentSubmissionsSchema,
  LcTopicsSchema,
} from "./schemas.ts";
import { ProviderError } from "../../sync/backoff.ts";

/** The hard cap LeetCode enforces regardless of the `limit` argument (F25). */
export const RECENT_WINDOW_SIZE = 20;

export interface LeetCodeProviderOptions {
  readonly username: string;
  readonly client: LeetCodeClient;
  readonly timeZone: string;
  readonly onLimitation?: (capability: string, limitation: Limitation) => Promise<void>;
  /**
   * Called when the window came back full with nothing already known in it.
   *
   * Receives only the window's own bounds; deciding WHAT was missed is the
   * caller's job, because it depends on coverage this adapter does not read.
   * Deliberately not given a pre-built date range to record: the window's own
   * range is the data we HAVE, and recording that as a gap would make the API
   * report held data as missing.
   */
  readonly onWindowSaturated?: (window: {
    from: LocalDate;
    to: LocalDate;
    windowSize: number;
  }) => Promise<void>;
  /** How many of these submission ids we already hold, for gap detection. */
  readonly countKnownSubmissions?: (externalIds: readonly string[]) => Promise<number>;
  /** Fetch per-problem difficulty/tags. Disabled in some tests. */
  readonly enrichProblems?: boolean;
  /**
   * Slugs of stored problems that still have no difficulty.
   *
   * LeetCode has no bulk problem endpoint, so enrichment is one request per
   * problem. Driving it from "what do we hold that is still unknown" keeps
   * that bounded and self-terminating, instead of re-fetching every problem
   * on every sync.
   */
  readonly listProblemsNeedingMetadata?: () => Promise<string[]>;
}

type Tx = Prisma.TransactionClient;

export function checkLeetCodeConfig(env: Record<string, string | undefined>): ConfigStatus {
  const username = env["LEETCODE_USERNAME"];
  const missing = username === undefined || username === "" ? ["LEETCODE_USERNAME"] : [];
  return {
    configured: missing.length === 0,
    missing,
    ...(missing.length > 0
      ? {
          reason:
            "Set LEETCODE_USERNAME in .env. Only public profile data is read, so " +
            "no session cookie or token is needed - leave LEETCODE_SESSION empty.",
        }
      : {}),
  };
}

export function createLeetCodeProvider(options: LeetCodeProviderOptions): DataProvider {
  const { client, username, timeZone } = options;

  const limit = async (capability: string, limitation: Limitation): Promise<void> => {
    await options.onLimitation?.(capability, limitation);
  };
  const signalOf = (ctx: SyncContext): { signal?: AbortSignal } =>
    ctx.signal === undefined ? {} : { signal: ctx.signal };

  /** Turns a "user not found" into a terminal, non-retryable failure. */
  const asTerminal = <T>(fn: () => T): T => {
    try {
      return fn();
    } catch (error) {
      if (error instanceof LeetCodeUserNotFoundError) {
        throw new ProviderError("NOT_FOUND", error.message, { cause: error });
      }
      throw error;
    }
  };

  /** Writes one lifetime figure as a dated snapshot. */
  async function snapshot(
    db: Tx,
    metricKey: string,
    value: number | null,
    periodStart: Date,
  ): Promise<void> {
    // Null means "LeetCode did not report this". Storing 0 would fabricate a
    // measurement, and a trend line through fabricated zeros is worse than a
    // gap in the series.
    if (value === null) return;
    await db.metricSnapshot.upsert({
      where: {
        metricKey_provider_granularity_periodStart: {
          metricKey,
          provider: "LEETCODE",
          granularity: "DAY",
          periodStart,
        },
      },
      update: { value },
      create: {
        metricKey,
        provider: "LEETCODE",
        granularity: "DAY",
        periodStart,
        periodEnd: periodStart,
        value,
      },
    });
  }

  // -------------------------------------------------------------------------
  // profile - lifetime statistics
  // -------------------------------------------------------------------------
  const profileSync: CapabilitySync<LcProfileRecord> = {
    capability: "profile",
    // These are LeetCode's own lifetime totals. They describe the account's
    // entire history and prove nothing about any particular date, which is
    // exactly why they must never be confused with the observed submission
    // window.
    coverageKind: "LIFETIME_REPORTED",
    // This is the capability that resolves LEETCODE_USERNAME to an account. If
    // it fails, we do not know whose data the rest of the run collected, so the
    // whole run is FAILED rather than PARTIAL_SUCCESS.
    identityCritical: true,
    historyLimitReason:
      "LeetCode reports lifetime totals as current values only, with no history " +
      "endpoint. Historical trends accrue from the daily snapshots this sync writes.",

    async *fetch(ctx) {
      const raw = await client.graphql<unknown>(PROFILE_QUERY, { username }, signalOf(ctx));
      const parsed = LcProfileSchema.parse(raw);
      yield {
        capability: "profile",
        items: [asTerminal(() => normalizeProfile(parsed, username))],
        pageCursor: null,
        fetchedAt: new Date(),
      };
    },

    normalize(batch, ctx) {
      const snapshotDate = toLocalDate(batch.fetchedAt, ctx.timeZone);
      return {
        capability: "profile",
        events: [],
        records: batch.items,
        observedRange: { from: snapshotDate, to: snapshotDate },
      };
    },

    async persist(batch, tx) {
      const record = (batch.records as LcProfileRecord[])[0];
      if (record === undefined) return { created: 0, updated: 0, skipped: 0, failed: 0 };
      const db = tx as Tx;

      await db.integration.update({
        where: { provider: "LEETCODE" },
        data: {
          externalUsername: record.username,
          settings: sanitizeMetadata({
            realName: record.realName,
            countryName: record.countryName,
            school: record.school,
            company: record.company,
            githubUrl: record.githubUrl,
            languages: record.languages.map((l) => `${l.language}:${l.problemsSolved}`),
          }).value as Prisma.InputJsonValue,
        },
      });

      const today = localDateToDbDate(toLocalDate(new Date(), timeZone));

      // LIFETIME figures, snapshotted. These are the authoritative solved
      // counts - never derived from our stored submission rows.
      await snapshot(db, "leetcode.solved.unique", record.solvedByDifficulty["All"]?.solved ?? null, today);
      await snapshot(db, "leetcode.solved.easy", record.solvedByDifficulty["Easy"]?.solved ?? null, today);
      await snapshot(db, "leetcode.solved.medium", record.solvedByDifficulty["Medium"]?.solved ?? null, today);
      await snapshot(db, "leetcode.solved.hard", record.solvedByDifficulty["Hard"]?.solved ?? null, today);
      await snapshot(
        db,
        "leetcode.accepted.submissions",
        record.solvedByDifficulty["All"]?.acceptedSubmissions ?? null,
        today,
      );
      await snapshot(db, "leetcode.submissions.total", record.totalSubmissions, today);
      await snapshot(db, "leetcode.problems.attempted", record.attemptedTotal, today);
      await snapshot(db, "leetcode.ranking.global", record.ranking, today);
      await snapshot(db, "leetcode.acceptance_rate", lifetimeAcceptanceRate(record), today);

      return { created: 0, updated: 1, skipped: 0, failed: 0 };
    },

    nextCursor: () => null,
  };

  // -------------------------------------------------------------------------
  // topics - provider-reported aggregates
  // -------------------------------------------------------------------------
  const topicsSync: CapabilitySync<LcTopicRecord> = {
    capability: "topics",
    // Per-tag counts are lifetime figures LeetCode computes.
    coverageKind: "LIFETIME_REPORTED",
    historyLimitReason:
      "LeetCode reports per-tag solved counts as aggregates only, never per " +
      "submission, so topic history accrues from these snapshots.",

    async *fetch(ctx) {
      const raw = await client.graphql<unknown>(TOPICS_QUERY, { username }, signalOf(ctx));
      const parsed = LcTopicsSchema.parse(raw);
      yield {
        capability: "topics",
        items: asTerminal(() => normalizeTopics(parsed, username)),
        pageCursor: null,
        fetchedAt: new Date(),
      };
    },

    normalize(batch, ctx) {
      const snapshotDate = toLocalDate(batch.fetchedAt, ctx.timeZone);
      return {
        capability: "topics",
        events: [],
        records: batch.items,
        observedRange: { from: snapshotDate, to: snapshotDate },
      };
    },

    async persist(batch, tx) {
      const records = batch.records as LcTopicRecord[];
      const db = tx as Tx;
      const today = localDateToDbDate(toLocalDate(new Date(), timeZone));
      let updated = 0;

      for (const record of records) {
        // Tag rows exist so topic names are queryable; the solved COUNT is a
        // snapshot because it is a provider aggregate, not something we can
        // recompute from our partial submission window.
        await db.tag.upsert({
          where: { provider_slug: { provider: "LEETCODE", slug: record.tagSlug } },
          update: { name: record.tagName },
          create: { provider: "LEETCODE", slug: record.tagSlug, name: record.tagName },
        });
        await snapshot(db, `leetcode.topic.${record.tagSlug}.solved`, record.problemsSolved, today);
        updated += 1;
      }

      return { created: 0, updated, skipped: 0, failed: 0 };
    },

    nextCursor: () => null,
  };

  // -------------------------------------------------------------------------
  // contests
  // -------------------------------------------------------------------------
  const contestsSync: CapabilitySync<unknown> = {
    capability: "contests",
    // Itemised contest participations.
    coverageKind: "EVENT_HISTORY",

    async *fetch(ctx) {
      const raw = await client.graphql<unknown>(CONTESTS_QUERY, { username }, signalOf(ctx));
      yield {
        capability: "contests",
        items: [LcContestsSchema.parse(raw)],
        pageCursor: null,
        fetchedAt: new Date(),
      };
    },

    normalize(batch, ctx) {
      return normalizeContestsBatch(
        LcContestsSchema.parse(batch.items[0]),
        ctx.timeZone,
      );
    },

    async persist(batch, tx) {
      const records = (batch.records as LcContestsRecords[])[0];
      if (records === undefined) return { created: 0, updated: 0, skipped: 0, failed: 0 };
      const db = tx as Tx;
      const today = localDateToDbDate(toLocalDate(new Date(), timeZone));

      // Null for a user who has never competed, and stays null (F7).
      await snapshot(db, "leetcode.contest.rating", records.summary.rating, today);
      await snapshot(db, "leetcode.contest.global_ranking", records.summary.globalRanking, today);
      await snapshot(
        db,
        "leetcode.contest.attended",
        records.summary.attendedContestsCount,
        today,
      );
      await snapshot(db, "leetcode.contest.top_percentage", records.summary.topPercentage, today);

      let created = 0;
      let updated = 0;
      for (const contest of records.contests) {
        const row = await db.contest.upsert({
          where: {
            provider_externalId: { provider: "LEETCODE", externalId: contest.externalId },
          },
          update: { name: contest.title, startedAt: contest.startedAt },
          create: {
            provider: "LEETCODE",
            externalId: contest.externalId,
            name: contest.title,
            startedAt: contest.startedAt,
          },
          select: { id: true },
        });

        const existing = await db.contestParticipation.findUnique({
          where: { contestId: row.id },
          select: { id: true },
        });

        const data = {
          provider: "LEETCODE" as const,
          rank: contest.ranking,
          // Stored exactly. `newRating` is DECIMAL(10,3), so LeetCode's
          // fractional ratings (1448.625) are first-class numeric data rather
          // than a rounded column shadowed by a copy in providerMetadata.
          // oldRating/ratingChange stay null: LeetCode does not report them,
          // and differencing adjacent history entries would be wrong whenever
          // a non-attended contest sits between two entries.
          newRating: contest.rating,
          problemsSolved: contest.problemsSolved,
          totalProblems: contest.totalProblems,
          participatedAt: contest.startedAt,
          localDate: localDateToDbDate(contest.localDate),
        };

        await db.contestParticipation.upsert({
          where: { contestId: row.id },
          update: data,
          create: { contestId: row.id, ...data },
        });

        if (existing === null) created += 1;
        else updated += 1;
      }

      return { created, updated, skipped: 0, failed: 0 };
    },

    nextCursor: (batch, previous) => batch.observedRange?.to ?? previous,
  };

  // -------------------------------------------------------------------------
  // recent_submissions - the 20-entry observation window
  // -------------------------------------------------------------------------
  const recentSubmissionsSync: CapabilitySync<unknown> = {
    capability: "recent_submissions",
    // Itemised submissions, but only the 20 most recent accepted ones are
    // ever visible - so coverage is strictly what was observed, and the
    // RECENT_ONLY_NO_BACKFILL limitation says the rest is unreachable.
    coverageKind: "EVENT_HISTORY",
    historyLimitReason:
      `LeetCode exposes at most ${RECENT_WINDOW_SIZE} recent ACCEPTED submissions ` +
      "with no cursor, offset or date filter. Older submissions cannot be " +
      "backfilled; this store accrues forward from the first sync.",

    async *fetch(ctx) {
      await limit("recent_submissions", {
        code: "RECENT_ONLY_NO_BACKFILL",
        detail:
          `Only the most recent ${RECENT_WINDOW_SIZE} accepted submissions are ` +
          `exposed by LeetCode, and only accepted ones. Submissions older than ` +
          `this window at the time of first sync can never be retrieved, and ` +
          `rejected submissions are not available at all.`,
      });

      const raw = await client.graphql<unknown>(
        RECENT_SUBMISSIONS_QUERY,
        { username, limit: RECENT_WINDOW_SIZE },
        signalOf(ctx),
      );
      const parsed = LcRecentSubmissionsSchema.parse(raw);
      const entries = parsed.recentAcSubmissionList ?? [];

      // GAP DETECTION.
      //
      // A full window where we already knew some entries means the window
      // still reaches back into data we hold, so nothing fell through. A full
      // window where EVERY entry is new means the window turned over entirely
      // between syncs - submissions in that interval may have been missed, and
      // there is no way to go back for them.
      if (entries.length >= RECENT_WINDOW_SIZE && options.countKnownSubmissions !== undefined) {
        const ids = entries.map((entry) => entry.id);
        const known = await options.countKnownSubmissions(ids);
        if (known === 0) {
          const stamps = entries
            .map((entry) => new Date(Number(entry.timestamp) * 1000))
            .sort((a, b) => a.getTime() - b.getTime());
          const from = toLocalDate(stamps[0] as Date, ctx.timeZone);
          const to = toLocalDate(stamps[stamps.length - 1] as Date, ctx.timeZone);
          ctx.logger.warn(
            "recent_submissions",
            "observation window turned over completely; submissions may have been missed",
            { windowFrom: from, windowTo: to, windowSize: entries.length },
          );
          await options.onWindowSaturated?.({ from, to, windowSize: entries.length });
        }
      }

      yield {
        capability: "recent_submissions",
        items: [parsed],
        pageCursor: null,
        fetchedAt: new Date(),
        ...(entries.length >= RECENT_WINDOW_SIZE
          ? { degraded: { reason: "observation window served at its maximum size" } }
          : {}),
      };
    },

    normalize(batch, ctx) {
      return normalizeRecentSubmissionsBatch(
        LcRecentSubmissionsSchema.parse(batch.items[0]),
        ctx.timeZone,
      );
    },

    async persist(batch, tx) {
      const records = batch.records as LcSubmissionRecord[];
      const db = tx as Tx;
      if (records.length === 0) return { created: 0, updated: 0, skipped: 0, failed: 0 };

      // Problems are keyed (LEETCODE, titleSlug). The provider column is what
      // keeps a LeetCode "Two Sum" distinct from any same-named problem on
      // another judge - titles are never used to merge across providers.
      const problemIds = new Map<string, string>();
      for (const record of records) {
        if (problemIds.has(record.titleSlug)) continue;
        const problem = await db.problem.upsert({
          where: {
            provider_externalId: { provider: "LEETCODE", externalId: record.titleSlug },
          },
          update: { title: record.title },
          create: {
            provider: "LEETCODE",
            externalId: record.titleSlug,
            title: record.title,
            slug: record.titleSlug,
            url: record.url,
          },
          select: { id: true },
        });
        problemIds.set(record.titleSlug, problem.id);
      }

      // LeetCode submission ids are stable, so this both deduplicates and
      // preserves everything once observed - permanently, since it can never
      // be re-fetched after the window moves on.
      const result = await db.problemSubmission.createMany({
        data: records.map((record) => ({
          provider: "LEETCODE" as const,
          externalId: record.externalId,
          problemId: problemIds.get(record.titleSlug) ?? null,
          submittedAt: record.submittedAt,
          localDate: localDateToDbDate(record.localDate),
          // Every entry from this endpoint is accepted by definition.
          verdict: "ACCEPTED" as const,
          rawVerdict: "Accepted",
          isAccepted: true,
          url: record.url,
        })),
        skipDuplicates: true,
      });

      return {
        created: result.count,
        updated: 0,
        skipped: records.length - result.count,
        failed: 0,
      };
    },

    nextCursor: (batch, previous) => batch.observedRange?.to ?? previous,
  };

  // -------------------------------------------------------------------------
  // problem_metadata - difficulty and tags for problems we have observed
  // -------------------------------------------------------------------------
  const problemMetadataSync: CapabilitySync<unknown> = {
    capability: "problem_metadata",
    // Difficulty and tags are current problem attributes.
    coverageKind: "SNAPSHOT",
    historyLimitReason:
      "Problem difficulty and tags are current attributes, fetched per problem " +
      "for problems that appear in the observation window.",

    async *fetch(ctx) {
      if (options.enrichProblems === false) return;
      const pending = await options.listProblemsNeedingMetadata?.();
      if (pending === undefined || pending.length === 0) return;

      // One request per problem, so this is bounded to problems we actually
      // hold and still lack a difficulty for. There is no bulk endpoint.
      for (const slug of pending.slice(0, 25)) {
        try {
          const raw = await client.graphql<unknown>(
            PROBLEM_QUERY,
            { titleSlug: slug },
            signalOf(ctx),
          );
          const parsed = LcProblemSchema.parse(raw);
          if (parsed.question === null) continue;
          yield {
            capability: "problem_metadata",
            items: [parsed.question],
            pageCursor: slug,
            fetchedAt: new Date(),
          };
        } catch (error) {
          // A single unavailable problem must not fail the capability.
          if (error instanceof ProviderError && error.kind === "NOT_FOUND") {
            ctx.logger.warn("problem_metadata", "problem not retrievable; skipping", { slug });
            continue;
          }
          throw error;
        }
      }
    },

    normalize(batch, ctx) {
      const snapshotDate = toLocalDate(batch.fetchedAt, ctx.timeZone);
      return {
        capability: "problem_metadata",
        events: [],
        records: batch.items,
        observedRange: { from: snapshotDate, to: snapshotDate },
      };
    },

    async persist(batch, tx) {
      const db = tx as Tx;
      const questions = batch.records as Array<{
        titleSlug: string;
        title: string;
        difficulty?: string | null;
        topicTags?: Array<{ name: string; slug: string }> | null;
        questionFrontendId?: string | null;
      }>;
      let updated = 0;

      for (const question of questions) {
        const problem = await db.problem.update({
          where: {
            provider_externalId: { provider: "LEETCODE", externalId: question.titleSlug },
          },
          data: {
            difficulty: mapDifficulty(question.difficulty),
            metadata: sanitizeMetadata({ frontendId: question.questionFrontendId })
              .value as Prisma.InputJsonValue,
          },
          select: { id: true },
        });

        for (const tag of question.topicTags ?? []) {
          const tagRow = await db.tag.upsert({
            where: { provider_slug: { provider: "LEETCODE", slug: tag.slug } },
            update: { name: tag.name },
            create: { provider: "LEETCODE", slug: tag.slug, name: tag.name },
            select: { id: true },
          });
          await db.problemTag.upsert({
            where: { problemId_tagId: { problemId: problem.id, tagId: tagRow.id } },
            update: {},
            create: { problemId: problem.id, tagId: tagRow.id },
          });
        }
        updated += 1;
      }

      return { created: 0, updated, skipped: 0, failed: 0 };
    },

    nextCursor: () => null,
  };

  return {
    key: "LEETCODE",
    displayName: "LeetCode",
    checkConfig: (env) => checkLeetCodeConfig(env),
    // recent_submissions creates the problem rows problem_metadata enriches.
    syncs: [
      profileSync,
      topicsSync,
      contestsSync,
      recentSubmissionsSync,
      problemMetadataSync,
    ] as never,
  };
}
