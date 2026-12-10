/**
 * The WakaTime provider: three capabilities on the shared sync engine.
 *
 *   profile         - who the account is, and critically WHICH TIMEZONE its
 *                     days are aggregated in. identityCritical.
 *   all_time        - the lifetime total, and the earliest date the account
 *                     has any data for. Used to bound the backfill honestly.
 *   daily_summaries - the real payload: one revisable row per local day, with
 *                     five non-additive breakdowns each.
 *
 * ---------------------------------------------------------------------------
 * THE RETENTION WINDOW IS MEASURED, NOT ASSUMED
 * ---------------------------------------------------------------------------
 * WakaTime's free plan restricts how far back summaries can be read, and the
 * exact boundary is a property of the account and of whatever the plan happens
 * to be today - not a constant worth hardcoding (requirement 1). So the
 * backfill walks backwards in chunks and lets the provider tell us where the
 * wall is: a 402 (plan restriction) or an empty chunk older than data we know
 * exists ends the walk, records the measured boundary as a PLAN_RESTRICTED
 * limitation, and opens a coverage gap for the inaccessible stretch that
 * `all_time` says exists but summaries will not serve.
 *
 * ---------------------------------------------------------------------------
 * SUMMARIES ARE REVISABLE RECORDS
 * ---------------------------------------------------------------------------
 * Today's total grows all day, and earlier days receive late heartbeats when a
 * machine reconnects (requirement 5). So a summary is upserted, not inserted:
 * a later value REPLACES the earlier one, the previous figure is kept in
 * `previous_total_seconds` and `revision_count` is bumped, so a number moving
 * is observable rather than silent. Breakdown rows for a revised day are
 * replaced wholesale, because a language that stopped appearing must not
 * linger as a stale row.
 *
 * An incremental run always re-reads the last `WAKATIME_OVERLAP_DAYS` days
 * regardless of the cursor (requirement 6) - reading strictly "since the last
 * sync" would freeze exactly the days most likely to still be moving.
 */
import type { Prisma } from "../../generated/prisma/client.ts";
import { sanitizeMetadata } from "../../lib/metadata.ts";
import {
  addLocalDays,
  diffLocalDays,
  localDateToDbDate,
  toLocalDate,
  todayLocalDate,
  type LocalDate,
} from "../../lib/time.ts";
import { ProviderError } from "../../sync/backoff.ts";
import type { Limitation, LimitationCode } from "../../sync/coverage.ts";
import type {
  CapabilitySync,
  ConfigStatus,
  DataProvider,
  SyncContext,
} from "../types.ts";
import { looksLikePluginApiKey, WakaTimeClient } from "./client.ts";
import {
  normalizeAllTime,
  normalizeProfile,
  normalizeSummariesBatch,
  WakaTimeProfileUnavailableError,
  type WakaAllTimeRecord,
  type WakaDayRecord,
  type WakaProfileRecord,
} from "./normalize.ts";
import {
  WakaAllTimeSchema,
  WakaSummariesSchema,
  WakaUserSchema,
  type WakaSummariesPayload,
} from "./schemas.ts";

type Tx = Prisma.TransactionClient;

export interface WakaTimeProviderOptions {
  readonly client: WakaTimeClient;
  /** APP_TIMEZONE. Compared against the account's, never imposed on it. */
  readonly timeZone: string;
  /** Days re-read on every incremental run (requirement 6). */
  readonly overlapDays: number;
  /** Days per summaries request. */
  readonly chunkDays: number;
  readonly onLimitation?: (capability: string, limitation: Limitation) => Promise<void>;
  /** Withdraws a limitation whose condition no longer holds. */
  readonly onLimitationCleared?: (
    capability: string,
    code: LimitationCode,
  ) => Promise<void>;
  /**
   * Records the stretch that `all_time` says exists but the plan will not
   * serve. Called with the measured boundary, not a guessed retention period.
   */
  readonly onRetentionBoundary?: (detail: {
    readonly earliestServed: LocalDate;
    readonly accountEarliest: LocalDate | null;
    readonly measuredWindowDays: number;
  }) => Promise<void>;
  /** The earliest date the account has data for, learned from `all_time`. */
  readonly readAccountEarliest?: () => Promise<LocalDate | null>;
  readonly now?: () => Date;
}

export function checkWakaTimeConfig(env: Record<string, string | undefined>): ConfigStatus {
  const token = env["WAKATIME_OAUTH_TOKEN"];
  const apiKey = env["WAKATIME_API_KEY"];

  if (token !== undefined && token !== "") {
    // A plugin key pasted into the token variable fails in a way that looks
    // like a revoked secret, so name it up front instead.
    if (looksLikePluginApiKey(token)) {
      return {
        configured: false,
        missing: ["WAKATIME_OAUTH_TOKEN"],
        reason:
          "WAKATIME_OAUTH_TOKEN holds what looks like a plugin API key " +
          "(`waka_` + UUID) rather than a personal OAuth token " +
          "(`waka_tok_...`). WakaTime restricts API keys to editor plugins and " +
          "refuses them on every read endpoint. Create a personal OAuth token " +
          "at https://wakatime.com/oauth.",
      };
    }
    return { configured: true, missing: [] };
  }

  // The common case worth diagnosing: only the old API key is set.
  return {
    configured: false,
    missing: ["WAKATIME_OAUTH_TOKEN"],
    reason:
      apiKey !== undefined && apiKey !== ""
        ? "WAKATIME_API_KEY is set but WAKATIME_OAUTH_TOKEN is not. Since " +
          "2026-11-01 WakaTime API keys work only inside editor plugins; every " +
          "REST read answers HTTP 403 with \"API Keys are only for plugins, use " +
          "your personal oauth token\". Create a personal OAuth token at " +
          "https://wakatime.com/oauth and set WAKATIME_OAUTH_TOKEN. The API key " +
          "can stay where it is - it is still what your editor plugins use."
        : "Set WAKATIME_OAUTH_TOKEN to a personal OAuth token from " +
          "https://wakatime.com/oauth. The plugin API key is not accepted by " +
          "the REST API.",
  };
}

export function createWakaTimeProvider(options: WakaTimeProviderOptions): DataProvider {
  const { client, timeZone, overlapDays, chunkDays } = options;
  const now = options.now ?? ((): Date => new Date());

  const limit = async (capability: string, limitation: Limitation): Promise<void> => {
    await options.onLimitation?.(capability, limitation);
  };
  const signalOf = (ctx: SyncContext): { signal?: AbortSignal } =>
    ctx.signal === undefined ? {} : { signal: ctx.signal };

  const asTerminal = <T>(fn: () => T): T => {
    try {
      return fn();
    } catch (error) {
      if (error instanceof WakaTimeProfileUnavailableError) {
        throw new ProviderError("NOT_FOUND", error.message, { cause: error });
      }
      throw error;
    }
  };

  /** Writes one figure as a dated snapshot. Null is never stored as 0. */
  async function snapshot(
    db: Tx,
    metricKey: string,
    value: number | null,
    periodStart: Date,
  ): Promise<void> {
    if (value === null) return;
    await db.metricSnapshot.upsert({
      where: {
        metricKey_provider_granularity_periodStart: {
          metricKey,
          provider: "WAKATIME",
          granularity: "DAY",
          periodStart,
        },
      },
      update: { value },
      create: {
        metricKey,
        provider: "WAKATIME",
        granularity: "DAY",
        periodStart,
        periodEnd: periodStart,
        value,
      },
    });
  }

  // -------------------------------------------------------------------------
  // profile
  // -------------------------------------------------------------------------
  const profileSync: CapabilitySync<WakaProfileRecord> = {
    capability: "profile",
    // Current account attributes, including the timezone every stored date
    // is expressed in.
    coverageKind: "SNAPSHOT",
    // Resolves the token to an account AND tells us which timezone every
    // summary date is expressed in. Without it the dates are uninterpretable.
    identityCritical: true,
    historyLimitReason:
      "WakaTime reports profile attributes as current values only, with no " +
      "history endpoint. Trends accrue from the daily snapshots this sync writes.",

    async *fetch(ctx) {
      const raw = await client.get<unknown>("/users/current", {}, signalOf(ctx));
      const parsed = WakaUserSchema.parse(raw);
      const record = asTerminal(() => normalizeProfile(parsed));

      // Requirement 7: compare, record, never silently shift.
      if (record.timezone !== null && record.timezone !== timeZone) {
        await limit("daily_summaries", {
          code: "PROVIDER_TIMEZONE_MISMATCH",
          detail:
            `WakaTime aggregates this account's days in ${record.timezone}, not ` +
            `${timeZone}. Each daily total is already summed over 00:00-23:59 ` +
            `in ${record.timezone}, and a summed day cannot be re-cut into ` +
            `another zone, so dates are stored as the provider reports them. ` +
            `Set the WakaTime account timezone to ${timeZone} to make the two ` +
            `agree. Shifting the dates here would relabel one zone's midnight ` +
            `as another's, which would be false.`,
        });
        ctx.logger.warn("profile", "WakaTime account timezone differs from APP_TIMEZONE", {
          providerTimezone: record.timezone,
          appTimezone: timeZone,
        });
      }

      yield {
        capability: "profile",
        items: [record],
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
      const record = (batch.records as WakaProfileRecord[])[0];
      if (record === undefined) return { created: 0, updated: 0, skipped: 0, failed: 0 };
      const db = tx as Tx;

      // MERGED into whatever is already there, never replacing it.
      //
      // `settings` is shared between static configuration (written by the
      // seed) and facts the adapters write. Replacing the object wiped the
      // other kind - including `accountEarliestDate`, which all_time writes
      // and which is the floor that keeps zero-filled pre-account days out of
      // the database (F35). That only kept working because all_time happens to
      // run after profile in the same sync; a merge removes the dependency on
      // capability ordering entirely.
      const current = await db.integration.findUnique({
        where: { provider: "WAKATIME" },
        select: { settings: true },
      });

      await db.integration.update({
        where: { provider: "WAKATIME" },
        data: {
          externalUsername: record.username ?? record.displayName,
          settings: sanitizeMetadata({
            ...((current?.settings ?? {}) as Record<string, unknown>),
            displayName: record.displayName,
            fullName: record.fullName,
            website: record.website,
            city: record.city,
            // The field that makes every stored date interpretable.
            providerTimezone: record.timezone,
            appTimezone: timeZone,
            timezoneMatchesApp: record.timezone === timeZone,
            accountCreatedAt: record.createdAt?.toISOString() ?? null,
            lastHeartbeatAt: record.lastHeartbeatAt?.toISOString() ?? null,
            lastPluginName: record.lastPluginName,
            // Written only when the provider actually reports them. Measured
            // live: /users/current returns NO `plan` or `has_premium_features`
            // field at all, so writing the resulting nulls would overwrite the
            // configured value with "unknown" on every single sync.
            ...(record.plan !== null ? { plan: record.plan } : {}),
            ...(record.hasPremiumFeatures !== null
              ? { hasPremiumFeatures: record.hasPremiumFeatures }
              : {}),
          }).value as Prisma.InputJsonValue,
        },
      });

      return { created: 0, updated: 1, skipped: 0, failed: 0 };
    },

    nextCursor() {
      return null;
    },
  };

  // -------------------------------------------------------------------------
  // all_time
  // -------------------------------------------------------------------------
  const allTimeSync: CapabilitySync<WakaAllTimeRecord> = {
    capability: "all_time",
    // A provider-computed lifetime total.
    coverageKind: "LIFETIME_REPORTED",
    historyLimitReason:
      "A single lifetime total with no history endpoint. On the free plan " +
      "WakaTime recomputes ranges of a year or more on first request, so an " +
      "initial value can legitimately arrive flagged not-up-to-date.",

    async *fetch(ctx) {
      const raw = await client.get<unknown>("/users/current/all_time_since_today", {}, signalOf(ctx));
      const parsed = WakaAllTimeSchema.parse(raw);
      const record = normalizeAllTime(parsed);

      if (record.isUpToDate === false) {
        // Documented free-plan behaviour, and observed live: a summaries
        // request invalidates the aggregate, so this flips to false and back.
        // Not a failure, but the number is provisional and saying so beats
        // presenting it as settled.
        await limit("all_time", {
          code: "PROVIDER_STILL_COMPUTING",
          detail:
            `WakaTime reported is_up_to_date=false` +
            (record.percentCalculated === null
              ? ""
              : ` (${record.percentCalculated}% calculated)`) +
            `. The lifetime total is provisional and will settle on a later sync.`,
        });
      } else if (record.isUpToDate === true) {
        // Withdraw it. A transient caveat left behind becomes a false
        // statement about a figure that has since settled.
        await options.onLimitationCleared?.("all_time", "PROVIDER_STILL_COMPUTING");
      }

      yield {
        capability: "all_time",
        items: [record],
        pageCursor: null,
        fetchedAt: new Date(),
        ...(record.isUpToDate === false
          ? { degraded: { reason: "provider still computing the lifetime total" } }
          : {}),
      };
    },

    normalize(batch, ctx) {
      const record = batch.items[0];
      const snapshotDate = toLocalDate(batch.fetchedAt, ctx.timeZone);
      return {
        capability: "all_time",
        events: [],
        records: batch.items,
        // Coverage for this capability is the span the provider says the
        // account covers, when it says - not the requested window.
        observedRange:
          record?.earliestDate != null
            ? { from: record.earliestDate, to: record.latestDate ?? snapshotDate }
            : { from: snapshotDate, to: snapshotDate },
      };
    },

    async persist(batch, tx) {
      const record = (batch.records as WakaAllTimeRecord[])[0];
      if (record === undefined) return { created: 0, updated: 0, skipped: 0, failed: 0 };
      const db = tx as Tx;
      const today = localDateToDbDate(toLocalDate(now(), timeZone));

      await snapshot(db, "wakatime.all_time.seconds", record.totalSeconds, today);
      await snapshot(db, "wakatime.all_time.daily_average_seconds", record.dailyAverageSeconds, today);

      // Stored so the summaries backfill knows how far back there is anything
      // to look for, and so the retention wall can be measured against it.
      const integration = await db.integration.findUnique({
        where: { provider: "WAKATIME" },
        select: { settings: true },
      });
      const existing = (integration?.settings ?? {}) as Record<string, unknown>;
      await db.integration.update({
        where: { provider: "WAKATIME" },
        data: {
          settings: sanitizeMetadata({
            ...existing,
            accountEarliestDate: record.earliestDate,
            allTimeIsUpToDate: record.isUpToDate,
            allTimeHumanReadable: record.humanReadable,
          }).value as Prisma.InputJsonValue,
        },
      });

      return { created: 0, updated: 1, skipped: 0, failed: 0 };
    },

    nextCursor() {
      return null;
    },
  };

  // -------------------------------------------------------------------------
  // daily_summaries
  // -------------------------------------------------------------------------
  const summariesSync: CapabilitySync<WakaSummariesPayload> = {
    capability: "daily_summaries",
    // One record per local day across the measured window. Note the window
    // is MEASURED, not requested: the walk is clamped to the account's own
    // first day because WakaTime zero-fills anything older (F35).
    coverageKind: "DAILY_COVERAGE",
    historyLimitReason:
      "How far back summaries can be read is a property of the WakaTime plan " +
      "and is MEASURED on each backfill rather than assumed: the walk stops " +
      "where the provider stops serving and records the boundary it found.",

    async *fetch(ctx) {
      const today = todayLocalDate(timeZone, now());

      // Requirement 6: an incremental run always re-reads the recent overlap,
      // whatever the cursor says, because those days are still moving.
      const windowStart =
        ctx.mode === "INCREMENTAL"
          ? addLocalDays(today, -(overlapDays - 1))
          : toLocalDate(ctx.window.start, timeZone);

      if (ctx.mode === "INCREMENTAL") {
        ctx.logger.info("daily_summaries", "re-reading the recent overlap window", {
          overlapDays,
          from: windowStart,
          to: today,
        });
      }

      const accountEarliest = (await options.readAccountEarliest?.()) ?? null;

      // ---------------------------------------------------------------------
      // THE FLOOR IS THE ACCOUNT'S OWN FIRST DAY, AND IT IS LOAD-BEARING.
      //
      // Measured live (F35): WakaTime answers HTTP 200 with a ZERO-FILLED day
      // for ANY date requested - including dates years before the account
      // existed. Asking for 2026-01-01 on an account created 2026-12-08
      // returned seven days of `total_seconds: 0`, not a 402 and not an empty
      // array.
      //
      // Those zeros are not measurements. Storing them would assert "the owner
      // did no coding on 2026-01-01" when the truth is "no measurement could
      // possibly exist for that date" - exactly the zero-versus-unknown
      // conflation requirement 4 forbids. So the walk is clamped to the first
      // day the account itself has, and days before it are never requested and
      // never stored.
      // ---------------------------------------------------------------------
      const floor =
        accountEarliest !== null && diffLocalDays(accountEarliest, windowStart) < 0
          ? accountEarliest
          : windowStart;

      if (accountEarliest === null) {
        // Without a first-data date there is nothing to clamp against, and the
        // zero-fill behaviour means the provider will cheerfully answer for
        // every date asked. Say so rather than storing the zeros silently.
        await limit("daily_summaries", {
          code: "PROVIDER_ZERO_FILLS_HISTORY",
          detail:
            `WakaTime did not report a first-data date for this account, so the ` +
            `backfill could not be clamped to the account's own lifetime. Because ` +
            `the API answers HTTP 200 with zero-filled days for any date ` +
            `requested, zero-second days at the older end of this range may mean ` +
            `"no data exists" rather than "no coding happened".`,
        });
      }

      let chunkEnd = today;
      // Collected rather than min-tracked in place: TypeScript's narrowing of a
      // reassigned `let` across an async generator loop is not worth fighting,
      // and a sorted list at the end is clearer anyway.
      const servedDates: string[] = [];
      let planWallHit = false;

      // Walk backwards so the newest (most useful, most revisable) data lands
      // first and a mid-run abort still leaves the recent window correct.
      while (diffLocalDays(floor, chunkEnd) >= 0) {
        const chunkStart = maxDate(floor, addLocalDays(chunkEnd, -(chunkDays - 1)));

        let parsed: WakaSummariesPayload;
        try {
          const raw = await client.get<unknown>(
            "/users/current/summaries",
            { start: chunkStart, end: chunkEnd },
            signalOf(ctx),
          );
          parsed = WakaSummariesSchema.parse(raw);
        } catch (error) {
          // 402 is the plan wall. It is a measurement, not a failure: we have
          // just learned exactly how far back this account can be read.
          if (error instanceof ProviderError && error.status === 402) {
            planWallHit = true;
            ctx.logger.warn("daily_summaries", "reached the plan's retention wall", {
              refusedFrom: chunkStart,
              refusedTo: chunkEnd,
            });
            break;
          }
          throw error;
        }

        const days = parsed.data;
        if (days.length === 0) {
          // Kept as a defensive path for plans and accounts that behave this
          // way, but measured against this account it never fires: WakaTime
          // zero-fills instead of returning nothing (F35). Which is precisely
          // why the floor above, not this branch, is what keeps unmeasurable
          // dates out of the database.
          if (servedDates.length > 0) {
            planWallHit = true;
            ctx.logger.warn("daily_summaries", "provider served an empty chunk; treating as the wall", {
              from: chunkStart,
              to: chunkEnd,
            });
            break;
          }
        } else {
          for (const day of days) servedDates.push(day.range.date);
          yield {
            capability: "daily_summaries",
            items: [parsed],
            pageCursor: chunkStart,
            fetchedAt: new Date(),
            // Carried to normalize() so a zero day is only stored when it can
            // be attributed to a date the account could have data for. Without
            // the floor, a zero might mean "no account yet" rather than "no
            // coding", and storing it would fabricate a measurement (F35).
            meta: { trustZeroDays: accountEarliest !== null },
            // What this chunk ACTUALLY asked for. The engine would otherwise
            // assume the requested window, and since the walk is clamped to
            // the account's first day, DAILY_COVERAGE would then claim
            // verified zeros for dates before the account existed.
            sweptRange: { from: chunkStart, to: chunkEnd },
            ...(parsed.is_truncated === true
              ? { degraded: { reason: "provider flagged this range truncated" } }
              : {}),
          };
        }

        chunkEnd = addLocalDays(chunkStart, -1);
      }

      // Requirement 1 + 11: report the window actually measured.
      const earliestServed = servedDates.sort()[0] as LocalDate | undefined;
      if (earliestServed !== undefined) {
        const measuredWindowDays = diffLocalDays(earliestServed, today) + 1;

        // Recorded on EVERY sync, not only when a wall is hit, because it is
        // the measurement that stops a reader over-trusting this provider:
        // WakaTime never refuses an old range, so "no 402 and no gaps" is NOT
        // evidence of complete history. The window below is bounded by what we
        // asked for and by the account's own first day - not by proof that
        // nothing older exists.
        await limit("daily_summaries", {
          code: "PROVIDER_ZERO_FILLS_HISTORY",
          detail:
            `WakaTime answers HTTP 200 with zero-filled days for any date range ` +
            `requested, including dates before this account existed (measured ` +
            `live: a request for 2026-01-01..2026-01-07 returned 7 zero days ` +
            `rather than a 402 or an empty array). Consequently the absence of a ` +
            `plan refusal and the absence of recorded coverage gaps prove NOTHING ` +
            `about historical completeness for this provider. This sync read ` +
            `${earliestServed}..${today} (${measuredWindowDays} day(s)), bounded ` +
            (accountEarliest === null
              ? `by the requested window only.`
              : `by the account's own first data date of ${accountEarliest}.`) +
            ` Zero-second days inside that range are genuine measurements; days ` +
            `outside it are not requested and not stored.`,
        });

        if (planWallHit) {
          await limit("daily_summaries", {
            code: "PLAN_RESTRICTED",
            detail:
              `Measured on this account: WakaTime served daily summaries back to ` +
              `${earliestServed} and refused or returned nothing older - a window ` +
              `of ${measuredWindowDays} day(s). This boundary was measured, not ` +
              `assumed from a documented retention period. Days already stored ` +
              `stay stored permanently, so coverage grows past this window over ` +
              `time even though the provider's own window does not.`,
          });
          await options.onRetentionBoundary?.({
            earliestServed,
            accountEarliest,
            measuredWindowDays,
          });
        }
        ctx.logger.info("daily_summaries", "measured accessible window", {
          earliestServed,
          latest: today,
          measuredWindowDays,
          planWallHit,
          clampedToAccountStart: accountEarliest,
        });
      }
    },

    normalize(batch) {
      const trustZeroDays = batch.meta?.["trustZeroDays"];
      return normalizeSummariesBatch(WakaSummariesSchema.parse(batch.items[0]), {
        trustZeroDays: trustZeroDays === undefined ? true : trustZeroDays === true,
      });
    },

    async persist(batch, tx) {
      const records = batch.records as WakaDayRecord[];
      const db = tx as Tx;
      let created = 0;
      let updated = 0;
      let skipped = 0;

      const today = todayLocalDate(timeZone, now());
      // A day is finalized once it is older than the overlap window: that is
      // precisely the point past which this adapter stops re-reading it, so
      // claiming finality any earlier would be a promise we do not keep.
      const finalizedBefore = addLocalDays(today, -(overlapDays - 1));

      for (const record of records) {
        const existing = await db.codingDaySummary.findUnique({
          where: { provider_date: { provider: "WAKATIME", date: localDateToDbDate(record.date) } },
          select: { id: true, totalSeconds: true, revisionCount: true },
        });

        const isFinalized = diffLocalDays(record.date, finalizedBefore) > 0;
        const changed = existing !== null && existing.totalSeconds !== record.totalSeconds;

        const summary = await db.codingDaySummary.upsert({
          where: { provider_date: { provider: "WAKATIME", date: localDateToDbDate(record.date) } },
          update: {
            totalSeconds: record.totalSeconds,
            humanReadableTotal: record.humanReadableTotal,
            isFinalized,
            syncedAt: new Date(),
            rangeStart: record.rangeStart,
            rangeEnd: record.rangeEnd,
            providerTimezone: record.providerTimezone,
            // Requirement 5: a revision is recorded, not silently applied.
            ...(changed
              ? {
                  revisionCount: existing.revisionCount + 1,
                  previousTotalSeconds: existing.totalSeconds,
                }
              : {}),
            providerMetadata: sanitizeMetadata({
              dimensionsAreAdditive: false,
            }).value as Prisma.InputJsonValue,
          },
          create: {
            provider: "WAKATIME",
            date: localDateToDbDate(record.date),
            totalSeconds: record.totalSeconds,
            humanReadableTotal: record.humanReadableTotal,
            isFinalized,
            rangeStart: record.rangeStart,
            rangeEnd: record.rangeEnd,
            providerTimezone: record.providerTimezone,
            providerMetadata: sanitizeMetadata({
              dimensionsAreAdditive: false,
            }).value as Prisma.InputJsonValue,
          },
          select: { id: true },
        });

        if (existing === null) created += 1;
        else if (changed) updated += 1;
        else skipped += 1;

        // Breakdowns are REPLACED, not merged: a language that stopped
        // appearing on a revised day must not survive as a stale row that
        // would then over-sum the dimension.
        await db.codingBreakdown.deleteMany({ where: { summaryId: summary.id } });
        if (record.breakdowns.length > 0) {
          await db.codingBreakdown.createMany({
            data: record.breakdowns.map((entry) => ({
              summaryId: summary.id,
              dimension: entry.dimension,
              name: entry.name,
              seconds: entry.seconds,
              ...(entry.percent === null ? {} : { percent: entry.percent }),
            })),
          });
        }

        // Daily seconds as a narrow metric, for the analytics phase.
        await db.dailyMetric.upsert({
          where: {
            provider_date_metricKey: {
              provider: "WAKATIME",
              date: localDateToDbDate(record.date),
              metricKey: "coding.seconds",
            },
          },
          update: { value: record.totalSeconds },
          create: {
            provider: "WAKATIME",
            date: localDateToDbDate(record.date),
            metricKey: "coding.seconds",
            value: record.totalSeconds,
          },
        });
      }

      return { created, updated, skipped, failed: 0 };
    },

    nextCursor(batch, previous) {
      // The cursor is the latest day observed. It is advisory only: the
      // overlap window re-reads recent days regardless, so a cursor that is
      // slightly behind costs an idempotent re-read, never lost data.
      const to = batch.observedRange?.to ?? null;
      if (to === null) return previous;
      return previous !== null && previous > to ? previous : to;
    },
  };

  return {
    key: "WAKATIME",
    displayName: "WakaTime",
    checkConfig: checkWakaTimeConfig,
    syncs: [
      profileSync,
      allTimeSync,
      summariesSync,
    ] as unknown as DataProvider["syncs"],
  };
}

function maxDate(a: LocalDate, b: LocalDate): LocalDate {
  return diffLocalDays(a, b) >= 0 ? b : a;
}
