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
import type { CoverageGapReason, Provider } from "../generated/prisma/enums.ts";
import { dbDateToLocalDate, localDateToDbDate, type LocalDate } from "../lib/time.ts";

export interface CapabilityState {
  readonly cursor: string | null;
  readonly earliestSyncedDate: LocalDate | null;
  readonly latestSyncedDate: LocalDate | null;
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
      earliestSyncedDate: null,
      latestSyncedDate: null,
      backfillCompleted: false,
      historyLimitReason: null,
    };
  }

  return {
    cursor: row.cursor,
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

  await tx.$executeRaw`
    INSERT INTO provider_coverage (
      id, provider, capability, earliest_synced_date, latest_synced_date,
      cursor, cursor_updated_at, backfill_completed, history_limit_reason,
      last_verified_at
    )
    VALUES (
      gen_random_uuid()::text,
      ${provider}::"Provider",
      ${capability},
      ${from}::date,
      ${to}::date,
      ${cursor},
      CASE WHEN ${touchCursor} THEN now() ELSE NULL END,
      ${update.backfillCompleted ?? false},
      ${update.historyLimitReason ?? null},
      now()
    )
    ON CONFLICT (provider, capability) DO UPDATE SET
      earliest_synced_date = LEAST(
        provider_coverage.earliest_synced_date,
        COALESCE(EXCLUDED.earliest_synced_date, provider_coverage.earliest_synced_date)
      ),
      latest_synced_date = GREATEST(
        provider_coverage.latest_synced_date,
        COALESCE(EXCLUDED.latest_synced_date, provider_coverage.latest_synced_date)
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

/** Marks gaps inside a successfully synced window as filled. */
export async function resolveGapsWithin(
  prisma: PrismaClient | Prisma.TransactionClient,
  provider: Provider,
  capability: string,
  from: LocalDate,
  to: LocalDate,
): Promise<number> {
  const result = await prisma.coverageGap.updateMany({
    where: {
      provider,
      capability,
      resolvedAt: null,
      startDate: { gte: localDateToDbDate(from) },
      endDate: { lte: localDateToDbDate(to) },
    },
    data: { resolvedAt: new Date() },
  });
  return result.count;
}
