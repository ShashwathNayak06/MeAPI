/**
 * Coverage and cursor state, per provider per capability.
 *
 * Two invariants this module exists to enforce:
 *
 *   1. **A cursor only advances after data is durably committed.** The engine
 *      calls `commitBatch()`, which writes the rows and the cursor in ONE
 *      transaction. If the process dies between batches, the cursor still
 *      points at the last batch that actually landed, so the next run re-reads
 *      from there - at worst doing idempotent work twice, never skipping.
 *
 *   2. **Coverage only widens over observed data.** `earliest/latestSyncedDate`
 *      move only to dates we genuinely saw rows for, so the API can tell
 *      "nothing happened" from "never synced" (requirement 4/5).
 */
import type { Prisma, PrismaClient } from "../generated/prisma/client.ts";
import type { CoverageGapReason, CoverageKind, Provider } from "../generated/prisma/enums.ts";
import {
  addLocalDays,
  dbDateToLocalDate,
  diffLocalDays,
  localDateToDbDate,
  type LocalDate,
} from "../lib/time.ts";

export interface CapabilityState {
  readonly cursor: string | null;
  readonly earliestSyncedDate: LocalDate | null;
  readonly latestSyncedDate: LocalDate | null;
  readonly sweptFrom: LocalDate | null;
  readonly sweptTo: LocalDate | null;
  readonly backfillCompleted: boolean;
  readonly historyLimitReason: string | null;
}

export async function readCapabilityState(
  prisma: PrismaClient,
  provider: Provider,
  capability: string,
): Promise<CapabilityState> {
  const row = await prisma.providerCoverage.findUnique({
    where: { provider_capability: { provider, capability } },
  });

  if (row === null) {
    return {
      cursor: null,
      sweptFrom: null,
      sweptTo: null,
      earliestSyncedDate: null,
      latestSyncedDate: null,
      backfillCompleted: false,
      historyLimitReason: null,
    };
  }

  return {
    cursor: row.cursor,
    sweptFrom: row.sweptFrom == null ? null : dbDateToLocalDate(row.sweptFrom),
    sweptTo: row.sweptTo == null ? null : dbDateToLocalDate(row.sweptTo),
    earliestSyncedDate:
      row.earliestSyncedDate === null ? null : dbDateToLocalDate(row.earliestSyncedDate),
    latestSyncedDate:
      row.latestSyncedDate === null ? null : dbDateToLocalDate(row.latestSyncedDate),
    backfillCompleted: row.backfillCompleted,
    historyLimitReason: row.historyLimitReason,
  };
}

export interface CoverageUpdate {
  readonly cursor?: string | null;
  /** What this row asserts; see the CoverageKind enum. */
  readonly coverageKind?: CoverageKind;
  /**
   * The window the capability asked for and completed. Widens like the
   * observed range does, because sweeping 2026-09-10..2026-12-10 and later
   * 2026-12-04..2026-12-11 means both stretches have now been looked at.
   */
  readonly sweptFrom?: LocalDate | null;
  readonly sweptTo?: LocalDate | null;
  readonly observedFrom?: LocalDate | null;
  readonly observedTo?: LocalDate | null;
  readonly backfillCompleted?: boolean;
  readonly historyLimitReason?: string | null;
}

/**
 * Widens coverage and advances the cursor, inside the caller's transaction.
 *
 * Deliberately uses raw SQL with LEAST/GREATEST rather than read-modify-write:
 * it makes the widening atomic at the database level, so two overlapping
 * writers cannot narrow coverage by each writing what it read.
 */
export async function upsertCoverage(
  // Accepts either the pooled client or a transaction client: both expose
  // $executeRaw, and the caller decides whether this must be atomic with the
  // rows it accompanies.
  tx: Pick<Prisma.TransactionClient, "$executeRaw">,
  provider: Provider,
  capability: string,
  update: CoverageUpdate,
): Promise<void> {
  const from = update.observedFrom == null ? null : localDateToDbDate(update.observedFrom);
  const to = update.observedTo == null ? null : localDateToDbDate(update.observedTo);
  const cursor = update.cursor === undefined ? null : update.cursor;
  const touchCursor = update.cursor !== undefined;
  const sweptFrom = update.sweptFrom == null ? null : localDateToDbDate(update.sweptFrom);
  const sweptTo = update.sweptTo == null ? null : localDateToDbDate(update.sweptTo);

  await tx.$executeRaw`
    INSERT INTO provider_coverage (
      id, provider, capability, coverage_kind, earliest_synced_date,
      latest_synced_date, swept_from, swept_to, cursor, cursor_updated_at,
      backfill_completed, history_limit_reason, last_verified_at
    )
    VALUES (
      gen_random_uuid()::text,
      ${provider}::"Provider",
      ${capability},
      ${update.coverageKind ?? "EVENT_HISTORY"}::"CoverageKind",
      ${from}::date,
      ${to}::date,
      ${sweptFrom}::date,
      ${sweptTo}::date,
      ${cursor},
      CASE WHEN ${touchCursor} THEN now() ELSE NULL END,
      ${update.backfillCompleted ?? false},
      ${update.historyLimitReason ?? null},
      now()
    )
    ON CONFLICT (provider, capability) DO UPDATE SET
      -- Declared by the capability, so a corrected declaration takes effect
      -- on the next sync rather than needing a migration.
      coverage_kind = EXCLUDED.coverage_kind,
      earliest_synced_date = LEAST(
        provider_coverage.earliest_synced_date,
        COALESCE(EXCLUDED.earliest_synced_date, provider_coverage.earliest_synced_date)
      ),
      latest_synced_date = GREATEST(
        provider_coverage.latest_synced_date,
        COALESCE(EXCLUDED.latest_synced_date, provider_coverage.latest_synced_date)
      ),
      -- Where we LOOKED, widened the same way as where we FOUND data.
      swept_from = LEAST(
        provider_coverage.swept_from,
        COALESCE(EXCLUDED.swept_from, provider_coverage.swept_from)
      ),
      swept_to = GREATEST(
        provider_coverage.swept_to,
        COALESCE(EXCLUDED.swept_to, provider_coverage.swept_to)
      ),
      cursor = CASE WHEN ${touchCursor} THEN EXCLUDED.cursor ELSE provider_coverage.cursor END,
      cursor_updated_at = CASE
        WHEN ${touchCursor} THEN now() ELSE provider_coverage.cursor_updated_at END,
      backfill_completed = provider_coverage.backfill_completed OR EXCLUDED.backfill_completed,
      history_limit_reason =
        COALESCE(EXCLUDED.history_limit_reason, provider_coverage.history_limit_reason),
      last_verified_at = now()
  `;
}

/**
 * A caveat about what coverage actually means for a capability.
 *
 * A successful sync of a window does NOT prove the window is fully
 * represented. These codes let a client tell "complete" from "complete as far
 * as the provider permits" without parsing prose (requirement 4).
 */
export type LimitationCode =
  /** Commits were listed from the default branch only. */
  | "DEFAULT_BRANCH_ONLY"
  /** One or more repositories could not be read (404/403). */
  | "REPOSITORY_INACCESSIBLE"
  /** A search slice hit the provider's result cap even at minimum width. */
  | "SEARCH_WINDOW_SATURATED"
  /** The provider aggregates private activity instead of itemising it. */
  | "PRIVATE_ACTIVITY_NOT_ITEMISED"
  /** The provider's plan or policy restricts how far back history goes. */
  | "PROVIDER_HISTORY_RESTRICTED"
  /** Only recent records are exposed; older history can never be backfilled. */
  | "RECENT_ONLY_NO_BACKFILL"
  /**
   * The provider's PLAN restricts the readable window, and the boundary here
   * was MEASURED against the live account rather than taken from documentation.
   * Distinct from PROVIDER_HISTORY_RESTRICTED, which is a policy that applies
   * to everyone; this one is specific to what this account can actually read.
   */
  | "PLAN_RESTRICTED"
  /**
   * The provider aggregates days in a different timezone than APP_TIMEZONE.
   * Already-summed days cannot be re-cut into another zone, so the dates are
   * the provider's and this says so instead of shifting them.
   */
  | "PROVIDER_TIMEZONE_MISMATCH"
  /**
   * The provider served a figure it is still recomputing, so the value is
   * provisional and will settle on a later sync.
   */
  | "PROVIDER_STILL_COMPUTING"
  /**
   * The provider answers successfully with ZERO-FILLED data for ranges it
   * cannot possibly have data for, instead of refusing or returning nothing.
   *
   * The consequence is the important part: for such a provider, neither the
   * absence of an error nor the absence of recorded coverage gaps is evidence
   * of historical completeness. A zero is only a measurement inside a range
   * the account could have produced data for.
   */
  | "PROVIDER_ZERO_FILLS_HISTORY";

export interface Limitation {
  readonly code: LimitationCode;
  readonly detail: string;
}

/**
 * Appends a limitation, replacing any existing entry with the same code.
 *
 * Done in SQL rather than read-modify-write so two capabilities finishing at
 * once cannot clobber each other's entries, and so a repeated sync produces one
 * entry per code instead of a growing pile of duplicates.
 */
export async function recordLimitation(
  tx: Pick<Prisma.TransactionClient, "$executeRaw">,
  provider: Provider,
  capability: string,
  limitation: Limitation,
): Promise<void> {
  const entry = JSON.stringify({
    code: limitation.code,
    detail: limitation.detail,
    recordedAt: new Date().toISOString(),
  });

  // INSERT ... ON CONFLICT rather than UPDATE: limitations are recorded during
  // fetch(), which runs BEFORE the first batch creates the coverage row. A
  // plain UPDATE silently matched zero rows and every caveat was lost.
  await tx.$executeRaw`
    INSERT INTO provider_coverage (
      id, provider, capability, backfill_completed, limitations, last_verified_at
    )
    VALUES (
      gen_random_uuid()::text,
      ${provider}::"Provider",
      ${capability},
      false,
      jsonb_build_array(${entry}::jsonb),
      now()
    )
    ON CONFLICT (provider, capability) DO UPDATE SET
      limitations = COALESCE(
        (
          SELECT jsonb_agg(element)
          FROM jsonb_array_elements(provider_coverage.limitations::jsonb) AS element
          WHERE element->>'code' <> ${limitation.code}
        ),
        '[]'::jsonb
      ) || jsonb_build_array(${entry}::jsonb),
      last_verified_at = now()
  `;
}

/**
 * Records a stretch of history we know we do not have.
 *
 * Idempotent on (provider, capability, startDate, endDate) so a repeatedly
 * failing window produces one gap row, not one per attempt.
 */
export async function recordCoverageGap(
  prisma: PrismaClient | Prisma.TransactionClient,
  provider: Provider,
  capability: string,
  gap: {
    startDate: LocalDate;
    endDate: LocalDate;
    reason: CoverageGapReason;
    detail?: string | null;
  },
): Promise<void> {
  await prisma.coverageGap.upsert({
    where: {
      provider_capability_startDate_endDate: {
        provider,
        capability,
        startDate: localDateToDbDate(gap.startDate),
        endDate: localDateToDbDate(gap.endDate),
      },
    },
    update: { reason: gap.reason, detail: gap.detail ?? null, resolvedAt: null },
    create: {
      provider,
      capability,
      startDate: localDateToDbDate(gap.startDate),
      endDate: localDateToDbDate(gap.endDate),
      reason: gap.reason,
      detail: gap.detail ?? null,
    },
  });
}

/**
 * Removes one limitation code from a capability's coverage row.
 *
 * Most limitations are permanent properties of a provider (LeetCode's 20-entry
 * cap will not change because we synced again). A few are TRANSIENT, and those
 * must be withdrawable or they become lies: WakaTime reports
 * `is_up_to_date: false` while it recomputes an aggregate, and once the figure
 * settles a caveat saying "this number is provisional" is simply wrong.
 *
 * Observed live on 2026-12-10: a summaries request invalidated the account's
 * all-time aggregate, so the sync captured `is_up_to_date=false (0%)` seconds
 * after a probe had seen `true (100%)`. Without this, that caveat would have
 * stayed on the coverage row for ever.
 *
 * Done in SQL for the same reason recordLimitation is: two capabilities
 * finishing at once must not clobber each other's entries.
 */
export async function clearLimitation(
  tx: Pick<Prisma.TransactionClient, "$executeRaw">,
  provider: Provider,
  capability: string,
  code: LimitationCode,
): Promise<void> {
  await tx.$executeRaw`
    UPDATE provider_coverage
    SET limitations = COALESCE(
          (
            SELECT jsonb_agg(entry)
            FROM jsonb_array_elements(limitations) AS entry
            WHERE entry ->> 'code' IS DISTINCT FROM ${code}
          ),
          '[]'::jsonb
        ),
        last_verified_at = now()
    WHERE provider = ${provider}::"Provider"
      AND capability = ${capability}
      AND limitations @> ${`[{"code":"${code}"}]`}::jsonb
  `;
}

/**
 * What happened when a sliding observation window came back saturated.
 *
 * `FIRST_SYNC` - no prior coverage, so there is no interval BETWEEN syncs to
 *   have lost anything in. What is unreachable is everything before the
 *   window, which is permanent and is stated as a coverage LIMITATION rather
 *   than a dated gap (an open-ended "everything before 2026-10-03" gap row
 *   would be unbounded and unresolvable).
 * `GAP_RECORDED` - whole calendar days fall between the last date we observed
 *   and the earliest date in the new window. Those days are genuinely missing.
 * `SATURATED_NO_DATE_GAP` - the window is contiguous with what we already hold,
 *   so no day is missing, but a full window with nothing familiar in it means
 *   entries may still have been lost WITHIN the boundary days. Unquantifiable
 *   and undated, so it is a limitation, not a gap.
 */
export type ObservationWindowOutcome =
  | "FIRST_SYNC"
  | "GAP_RECORDED"
  | "SATURATED_NO_DATE_GAP";

/**
 * Records what a saturated observation window actually failed to see.
 *
 * Providers that expose only "the most recent N items" (LeetCode's
 * `recentAcSubmissionList`, and any plan-limited feed) can lose history between
 * syncs, and the naive thing to record - the window's own date range - is
 * exactly wrong: those are the dates we DO hold, and a gap row subtracts from
 * coverage, so it would make the API report the data it has as missing.
 *
 * The missing interval is the stretch between the last date previously observed
 * and the earliest date in the new window. This reads coverage BEFORE the
 * engine widens it for the current batch, which is why it must be called from
 * `fetch`.
 */
export async function recordObservationWindowGap(
  prisma: PrismaClient | Prisma.TransactionClient,
  provider: Provider,
  capability: string,
  window: {
    /** Earliest local date present in the saturated window. */
    readonly from: LocalDate;
    /** Latest local date present in the saturated window. */
    readonly to: LocalDate;
    readonly windowSize: number;
    readonly reason: CoverageGapReason;
  },
): Promise<ObservationWindowOutcome> {
  const existing = await prisma.providerCoverage.findUnique({
    where: { provider_capability: { provider, capability } },
    select: { latestSyncedDate: true },
  });
  const previousTo =
    existing?.latestSyncedDate == null ? null : dbDateToLocalDate(existing.latestSyncedDate);

  if (previousTo === null) return "FIRST_SYNC";

  const gapFrom = addLocalDays(previousTo, 1);
  const gapTo = addLocalDays(window.from, -1);
  if (diffLocalDays(gapFrom, gapTo) < 0) {
    // Contiguous or overlapping: no whole day is unaccounted for.
    await recordLimitation(prisma, provider, capability, {
      code: "SEARCH_WINDOW_SATURATED",
      detail:
        `The ${window.windowSize}-item window came back full with nothing already ` +
        `known in it, so items may have been lost within ${previousTo}-${window.from} ` +
        `even though no whole day is missing.`,
    });
    return "SATURATED_NO_DATE_GAP";
  }

  await recordCoverageGap(prisma, provider, capability, {
    startDate: gapFrom,
    endDate: gapTo,
    reason: window.reason,
    detail:
      `The ${window.windowSize}-item window turned over completely between syncs: ` +
      `the oldest entry it returned is from ${window.from}, but the last date ` +
      `previously observed was ${previousTo}. Nothing between ${gapFrom} and ` +
      `${gapTo} was seen, and this provider offers no way to go back for it.`,
  });
  return "GAP_RECORDED";
}

/** Marks gaps inside a successfully synced window as filled. */
export async function resolveGapsWithin(
  prisma: PrismaClient | Prisma.TransactionClient,
  provider: Provider,
  capability: string,
  from: LocalDate,
  to: LocalDate,
  reason?: CoverageGapReason,
): Promise<number> {
  const result = await prisma.coverageGap.updateMany({
    where: {
      provider,
      capability,
      resolvedAt: null,
      startDate: { gte: localDateToDbDate(from) },
      endDate: { lte: localDateToDbDate(to) },
      ...(reason !== undefined ? { reason } : {}),
    },
    data: { resolvedAt: new Date() },
  });

  return result.count;
}
