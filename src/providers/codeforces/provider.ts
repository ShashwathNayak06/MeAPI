/**
 * The Codeforces provider: four capabilities on the same engine as GitHub.
 *
 * Nothing in src/sync/ changed to add this provider - that was the point of the
 * domain-neutral core. Capability order matters: `submissions` creates the
 * problem rows, and `problem_metadata` then confirms and fills their difficulty
 * and tags. `user.status` usually carries both, but not always (F22), so the
 * enrichment pass is a gap-filler rather than the sole source.
 */
import type { Prisma } from "../../generated/prisma/client.ts";
import { sanitizeMetadata } from "../../lib/metadata.ts";
import { localDateToDbDate, toLocalDate } from "../../lib/time.ts";
import type { Limitation } from "../../sync/coverage.ts";
import type {
  CapabilitySync,
  ConfigStatus,
  DataProvider,
  SyncContext,
} from "../types.ts";
import { CodeforcesClient } from "./client.ts";
import {
  normalizeContestsBatch,
  normalizeProblemMetadata,
  normalizeProfile,
  normalizeSubmissionsBatch,
  type CfContestRecord,
  type CfProblemMetadataRecord,
  type CfProfileRecord,
  type CfSubmissionRecord,
} from "./normalize.ts";
import {
  CfProblemsetSchema,
  CfRatingChangeListSchema,
  CfSubmissionListSchema,
  CfUserListSchema,
} from "./schemas.ts";

export interface CodeforcesProviderOptions {
  readonly handle: string;
  readonly client: CodeforcesClient;
  readonly timeZone: string;
  /** Submissions requested per page. Codeforces accepts large counts. */
  readonly pageSize?: number;
  /** Bounds the problemset enrichment pass in tests. */
  readonly enrichProblems?: boolean;
  /**
   * How long a downloaded problemset stays fresh. The response is multiple
   * megabytes and its contents change rarely, so re-downloading it on every
   * routine sync is pure waste.
   */
  readonly problemsetCacheTtlDays?: number;
  /**
   * How many problems were first seen AFTER the given instant.
   *
   * Lets the cache refresh as soon as newly attempted problems exist, instead
   * of making them wait out the TTL with no difficulty or tags.
   */
  readonly countProblemsAddedSince?: (since: Date) => Promise<number>;
  readonly onLimitation?: (capability: string, limitation: Limitation) => Promise<void>;
}

type Tx = Prisma.TransactionClient;

export function checkCodeforcesConfig(
  env: Record<string, string | undefined>,
): ConfigStatus {
  const handle = env["CODEFORCES_HANDLE"];
  const missing = handle === undefined || handle === "" ? ["CODEFORCES_HANDLE"] : [];
  return {
    configured: missing.length === 0,
    missing,
    ...(missing.length > 0
      ? {
          reason:
            "Set CODEFORCES_HANDLE in .env. The Codeforces API is public, so no " +
            "token or password is required.",
        }
      : {}),
  };
}

export function createCodeforcesProvider(
  options: CodeforcesProviderOptions,
): DataProvider {
  const { client, handle, timeZone } = options;
  const pageSize = options.pageSize ?? 1_000;
  const cacheTtlMs = (options.problemsetCacheTtlDays ?? 7) * 86_400_000;

  const limit = async (capability: string, limitation: Limitation): Promise<void> => {
    await options.onLimitation?.(capability, limitation);
  };

  const signalOf = (ctx: SyncContext): { signal?: AbortSignal } =>
    ctx.signal === undefined ? {} : { signal: ctx.signal };

  // -------------------------------------------------------------------------
  // profile
  // -------------------------------------------------------------------------
  const profileSync: CapabilitySync<CfProfileRecord> = {
    capability: "profile",
    // Rating, rank and contribution are current values; the rating SERIES
    // lives in contest participations, not here.
    coverageKind: "SNAPSHOT",
    historyLimitReason:
      "Codeforces exposes only the current profile; rating history comes from " +
      "the contests capability.",

    async *fetch(ctx) {
      const raw = await client.call("user.info", { handles: handle }, signalOf(ctx));
      const users = CfUserListSchema.parse(raw);
      const user = users[0];
      if (user === undefined) {
        // An empty array for a handle that "succeeded" is a contract surprise,
        // not zero activity.
        throw new Error(`Codeforces returned no user for handle "${handle}"`);
      }
      yield {
        capability: "profile",
        items: [normalizeProfile(user)],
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
      const record = (batch.records as CfProfileRecord[])[0];
      if (record === undefined) return { created: 0, updated: 0, skipped: 0, failed: 0 };
      const db = tx as Tx;

      await db.integration.update({
        where: { provider: "CODEFORCES" },
        data: {
          externalUsername: record.handle,
          settings: sanitizeMetadata({
            displayName: record.displayName,
            country: record.country,
            organization: record.organization,
            rank: record.rank,
            maxRank: record.maxRank,
            registeredAt: record.registeredAt?.toISOString() ?? null,
          }).value as Prisma.InputJsonValue,
        },
      });

      // Current rating is a "now" value with no history endpoint, so snapshot
      // it. Rating HISTORY comes from contest participations instead (D6).
      const today = localDateToDbDate(toLocalDate(new Date(), timeZone));
      for (const [metricKey, value] of [
        ["codeforces.rating.current", record.rating],
        ["codeforces.rating.max", record.maxRating],
        ["codeforces.contribution", record.contribution],
      ] as const) {
        // Null means unrated. Writing 0 would assert they competed and scored
        // nothing, which is a different claim.
        if (value === null) continue;
        await db.metricSnapshot.upsert({
          where: {
            metricKey_provider_granularity_periodStart: {
              metricKey,
              provider: "CODEFORCES",
              granularity: "DAY",
              periodStart: today,
            },
          },
          update: { value },
          create: {
            metricKey,
            provider: "CODEFORCES",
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
  // contests (rating history)
  // -------------------------------------------------------------------------
  const contestsSync: CapabilitySync<unknown> = {
    capability: "contests",
    // Itemised contest participations with their rating changes.
    coverageKind: "EVENT_HISTORY",

    async *fetch(ctx) {
      // user.rating returns the complete history in one call, so there is no
      // pagination and an incremental run is as cheap as a full one.
      const raw = await client.call("user.rating", { handle }, signalOf(ctx));
      yield {
        capability: "contests",
        items: CfRatingChangeListSchema.parse(raw),
        pageCursor: null,
        fetchedAt: new Date(),
      };
    },

    normalize(batch, ctx) {
      return normalizeContestsBatch(
        CfRatingChangeListSchema.parse(batch.items),
        ctx.timeZone,
      );
    },

    async persist(batch, tx) {
      const records = batch.records as CfContestRecord[];
      const db = tx as Tx;
      let created = 0;
      let updated = 0;

      for (const record of records) {
        const contest = await db.contest.upsert({
          where: {
            provider_externalId: { provider: "CODEFORCES", externalId: record.externalId },
          },
          update: { name: record.name, startedAt: record.participatedAt },
          create: {
            provider: "CODEFORCES",
            externalId: record.externalId,
            name: record.name,
            startedAt: record.participatedAt,
            url: `https://codeforces.com/contest/${record.externalId}`,
          },
          select: { id: true },
        });

        const existing = await db.contestParticipation.findUnique({
          where: { contestId: contest.id },
          select: { id: true },
        });

        const data = {
          provider: "CODEFORCES" as const,
          rank: record.rank,
          oldRating: record.oldRating,
          newRating: record.newRating,
          ratingChange: record.ratingChange,
          participatedAt: record.participatedAt,
          localDate: localDateToDbDate(record.localDate),
        };

        await db.contestParticipation.upsert({
          where: { contestId: contest.id },
          update: data,
          create: { contestId: contest.id, ...data },
        });

        if (existing === null) created += 1;
        else updated += 1;
      }

      return { created, updated, skipped: 0, failed: 0 };
    },

    nextCursor: (batch, previous) => batch.observedRange?.to ?? previous,
  };

  // -------------------------------------------------------------------------
  // submissions
  // -------------------------------------------------------------------------
  const submissionsSync: CapabilitySync<unknown> = {
    capability: "submissions",
    // Itemised submissions, and Codeforces serves the full history.
    coverageKind: "EVENT_HISTORY",
    historyLimitReason:
      "Codeforces serves the full submission history, so coverage is limited " +
      "only by the configured backfill start date.",

    async *fetch(ctx) {
      // `from` is 1-indexed and the list is newest-first. We walk until a
      // short page arrives, which is the documented end-of-list signal.
      let from = 1;
      let page = 0;

      for (;;) {
        page += 1;
        const raw = await client.call(
          "user.status",
          { handle, from, count: pageSize },
          signalOf(ctx),
        );
        const submissions = CfSubmissionListSchema.parse(raw);

        const batchSize = 20;

        for (let i = 0; i < submissions.length; i += batchSize) {
          yield {
            capability: "submissions",
            items: submissions.slice(i, i + batchSize),
            pageCursor: String(from),
            fetchedAt: new Date(),
          };
        }

        if (submissions.length < pageSize) {
          // The available submission history has been exhausted.
          // Report the verified window only after all batches were processed.
          yield {
            capability: "submissions",
            items: [],
            pageCursor: String(from),
            fetchedAt: new Date(),
            sweptRange: {
              from: toLocalDate(ctx.window.start, ctx.timeZone),
              to: toLocalDate(ctx.window.end, ctx.timeZone),
            },
          };
          break;
        }

        if (page >= 200) {
          throw new Error(
            "Codeforces submission pagination limit reached before history was exhausted",
          );
        }

        from += pageSize;
      }
    },

    normalize(batch, ctx) {
      return normalizeSubmissionsBatch(
        CfSubmissionListSchema.parse(batch.items),
        ctx.timeZone,
      );
    },

    async persist(batch, tx) {
      const records = batch.records as CfSubmissionRecord[];
      const db = tx as Tx;
      if (records.length === 0) return { created: 0, updated: 0, skipped: 0, failed: 0 };

      // Problems first: a submission references one, and the same problem
      // recurs across many submissions.
      const problemIds = new Map<string, string>();
      for (const record of records) {
        if (problemIds.has(record.problem.externalId)) continue;
        const problem = await db.problem.upsert({
          where: {
            provider_externalId: {
              provider: "CODEFORCES",
              externalId: record.problem.externalId,
            },
          },
          // Deliberately does NOT overwrite ratingValue with null: user.status
          // omits it, and problem_metadata is the authority for difficulty.
          update: {
            title: record.problem.title,
            ...(record.problem.ratingValue !== null
              ? { ratingValue: record.problem.ratingValue }
              : {}),
          },
          create: {
            provider: "CODEFORCES",
            externalId: record.problem.externalId,
            title: record.problem.title,
            problemIndex: record.problem.index,
            contestExternalId: record.problem.contestExternalId,
            ratingValue: record.problem.ratingValue,
            url: record.problem.url,
          },
          select: { id: true },
        });
        problemIds.set(record.problem.externalId, problem.id);

        // Tags when the payload carried them; problem_metadata fills the rest.
        for (const tagName of record.problem.tags) {
          const tag = await db.tag.upsert({
            where: { provider_slug: { provider: "CODEFORCES", slug: tagName } },
            update: {},
            create: { provider: "CODEFORCES", slug: tagName, name: tagName },
            select: { id: true },
          });
          await db.problemTag.upsert({
            where: { problemId_tagId: { problemId: problem.id, tagId: tag.id } },
            update: {},
            create: { problemId: problem.id, tagId: tag.id },
          });
        }
      }

      // Submission ids are globally unique, so createMany + skipDuplicates
      // gives idempotency and an accurate created/skipped split in one query.
      const result = await db.problemSubmission.createMany({
        data: records.map((record) => ({
          provider: "CODEFORCES" as const,
          externalId: record.externalId,
          problemId: problemIds.get(record.problem.externalId) ?? null,
          submittedAt: record.submittedAt,
          localDate: localDateToDbDate(record.localDate),
          verdict: record.verdict,
          rawVerdict: record.rawVerdict,
          isAccepted: record.isAccepted,
          language: record.language,
          runtimeMs: record.runtimeMs,
          memoryBytes: record.memoryBytes === null ? null : BigInt(record.memoryBytes),
          passedTestCount: record.passedTestCount,
          contestExternalId: record.contestExternalId,
          participantType: record.participantType,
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
  // problem_metadata (difficulty and tags)
  // -------------------------------------------------------------------------
  const problemMetadataSync: CapabilitySync<unknown> = {
    capability: "problem_metadata",
    // Difficulty ratings and tags are current problemset attributes, not a
    // historical series.
    coverageKind: "SNAPSHOT",
    historyLimitReason:
      "Difficulty ratings and tags are current problemset attributes, not a " +
      "historical series.",

    async *fetch(ctx) {
      // A standing caveat: ratings and tags are CURRENT values, so a problem's
      // difficulty at the moment it was solved is not recoverable.
      await limit("problem_metadata", {
        code: "PROVIDER_HISTORY_RESTRICTED",
        detail:
          "Problem difficulty and tags come from problemset.problems, which " +
          "reports current values only. The rating a problem had when it was " +
          "solved is not available from the API.",
      });

      if (options.enrichProblems === false) return;

      // CACHE GATE.
      //
      // problemset.problems is a single multi-megabyte response covering the
      // entire Codeforces archive (~10k problems). Downloading it on every
      // routine sync wastes bandwidth to learn almost nothing: a problem's
      // rating and tags change rarely, and new problems only matter once the
      // owner has attempted them.
      //
      // So an INCREMENTAL run skips it while the cached copy is fresh. The
      // capability cursor holds the last fetch instant. A FULL_BACKFILL always
      // refetches, which is the documented way to force a refresh.
      if (ctx.mode === "INCREMENTAL" && ctx.cursor !== null) {
        const lastFetched = Date.parse(ctx.cursor);
        if (!Number.isNaN(lastFetched)) {
          const ageMs = ctx.window.end.getTime() - lastFetched;

          // A fresh cache is not sufficient on its own: a problem attempted
          // since the last enrichment has no difficulty or tags yet, and
          // making it wait out the TTL would leave difficulty and topic
          // analytics wrong for up to a week. So the TTL is the *ceiling* on
          // staleness, not the only trigger.
          //
          // Keyed on "problems first seen after the cache timestamp" rather
          // than "problems missing a rating", because two of the owner's
          // problems are from an unrated `*special` contest and will never
          // have one - that test would refetch on every single sync forever.
          const newlyAttempted =
            options.countProblemsAddedSince === undefined
              ? 0
              : await options.countProblemsAddedSince(new Date(lastFetched));

          if (ageMs < cacheTtlMs && newlyAttempted === 0) {
            const ageDays = Math.floor(ageMs / 86_400_000);
            ctx.logger.info(
              "problem_metadata",
              `skipping problemset download; cached copy is ${ageDays}d old and no new problems`,
              { cacheTtlDays: Math.round(cacheTtlMs / 86_400_000) },
            );
            return;
          }

          if (newlyAttempted > 0) {
            ctx.logger.info(
              "problem_metadata",
              `refreshing problemset early: ${newlyAttempted} newly attempted problem(s) lack metadata`,
              { cacheAgeDays: Math.floor(ageMs / 86_400_000) },
            );
          }
        }
      }
      // One request returns the entire problemset. It is large, but it is the
      // ONLY source of problem difficulty - user.status omits `rating`
      // entirely (verified).
      const raw = await client.call("problemset.problems", {}, signalOf(ctx));
      const parsed = CfProblemsetSchema.parse(raw);
      yield {
        capability: "problem_metadata",
        items: parsed.problems,
        pageCursor: null,
        fetchedAt: new Date(),
      };
    },

    normalize(batch, ctx) {
      const snapshot = toLocalDate(batch.fetchedAt, ctx.timeZone);
      return {
        capability: "problem_metadata",
        events: [],
        records: normalizeProblemMetadata(
          CfProblemsetSchema.shape.problems.parse(batch.items),
        ),
        observedRange: { from: snapshot, to: snapshot },
      };
    },

    async persist(batch, tx) {
      const records = batch.records as CfProblemMetadataRecord[];
      const db = tx as Tx;

      // Only enrich problems we already store. The problemset has ~10k
      // entries; importing all of them would fill the table with problems the
      // user never attempted.
      const known = await db.problem.findMany({
        where: { provider: "CODEFORCES" },
        select: { id: true, externalId: true, ratingValue: true },
      });
      if (known.length === 0) return { created: 0, updated: 0, skipped: records.length, failed: 0 };

      const byExternalId = new Map(known.map((problem) => [problem.externalId, problem]));
      const tagCache = new Map<string, string>();
      let updated = 0;
      let skipped = 0;

      for (const record of records) {
        const existing = byExternalId.get(record.externalId);
        if (existing === undefined) {
          skipped += 1;
          continue;
        }

        if (record.ratingValue !== null && existing.ratingValue !== record.ratingValue) {
          await db.problem.update({
            where: { id: existing.id },
            data: { ratingValue: record.ratingValue },
          });
        }

        for (const tagName of record.tags) {
          let tagId = tagCache.get(tagName);
          if (tagId === undefined) {
            const tag = await db.tag.upsert({
              where: { provider_slug: { provider: "CODEFORCES", slug: tagName } },
              update: {},
              create: { provider: "CODEFORCES", slug: tagName, name: tagName },
              select: { id: true },
            });
            tagId = tag.id;
            tagCache.set(tagName, tagId);
          }
          await db.problemTag.upsert({
            where: { problemId_tagId: { problemId: existing.id, tagId } },
            update: {},
            create: { problemId: existing.id, tagId },
          });
        }
        updated += 1;
      }

      return { created: 0, updated, skipped, failed: 0 };
    },

    // The cursor IS the cache timestamp. Set only when a batch was actually
    // fetched, so a skipped run leaves the previous value - and therefore the
    // previous expiry - untouched.
    nextCursor: (batch, previous) =>
      (batch.records?.length ?? 0) > 0 ? new Date().toISOString() : previous,
  };

  return {
    key: "CODEFORCES",
    displayName: "Codeforces",
    checkConfig: (env) => checkCodeforcesConfig(env),
    // submissions creates the problem rows that problem_metadata enriches.
    syncs: [profileSync, contestsSync, submissionsSync, problemMetadataSync] as never,
  };
}
