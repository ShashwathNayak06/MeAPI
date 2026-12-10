/**
 * Data completeness (requirement 4).
 *
 * The central distinction this API must never blur:
 *
 *   NO_ACTIVITY  - we hold data for this range and you genuinely did nothing.
 *                  The honest answer is 0.
 *   NO_DATA      - we hold no data for this range. The honest answer is null.
 *                  Returning 0 here invents a fact.
 *   PARTIAL      - we hold some of the range. A sum over it is a lower bound,
 *                  not a total, and must be labelled as such.
 *   NEVER_SYNCED - the provider is configured but has never synced.
 *   NOT_CONFIGURED - no credentials/handle for this provider.
 *   PROVIDER_UNAVAILABLE - the provider is currently failing. Previously synced
 *                  data is still served; only the gap at the fresh end is
 *                  unknown.
 *
 * `asNumberOrNull` is the enforcement point: aggregation code cannot
 * accidentally emit a 0 for an unknown range, because it has to pass the status
 * through this function to get a value out.
 */
import { addLocalDays, diffLocalDays, type LocalDate } from "./time.ts";

export type DataStatus =
  | "OK"
  | "NO_ACTIVITY"
  | "NO_DATA"
  | "PARTIAL"
  | "NEVER_SYNCED"
  | "NOT_CONFIGURED"
  | "PROVIDER_UNAVAILABLE";

/** Statuses for which a numeric aggregate is a truthful answer. */
const STATUSES_WITH_TRUSTWORTHY_ZERO: ReadonlySet<DataStatus> = new Set<DataStatus>([
  "OK",
  "NO_ACTIVITY",
]);

export interface LocalDateRange {
  readonly from: LocalDate;
  readonly to: LocalDate;
}

export interface IntegrationState {
  readonly enabled: boolean;
  readonly configured: boolean;
  readonly lastSuccessfulSyncAt: Date | null;
  readonly consecutiveFailures: number;
  readonly backoffUntil: Date | null;
  readonly syncIntervalMinutes: number;
}

export interface CoverageState {
  readonly earliestSyncedDate: LocalDate | null;
  readonly latestSyncedDate: LocalDate | null;
  readonly backfillCompleted: boolean;
  readonly historyLimitReason: string | null;
  /**
   * Machine-readable caveats about what this coverage means. A fully covered
   * range can still be incomplete - default-branch-only collection, a
   * saturated search window, an inaccessible repository (requirement 4).
   */
  readonly limitations?: ReadonlyArray<{ code: string; detail: string }>;
}

export interface GapState {
  readonly startDate: LocalDate;
  readonly endDate: LocalDate;
  readonly reason: string;
  readonly detail: string | null;
}

export interface CompletenessInput {
  readonly requested: LocalDateRange;
  readonly integration: IntegrationState | null;
  readonly coverage: CoverageState | null;
  readonly gaps: readonly GapState[];
  /** Rows actually found in the requested range. */
  readonly observedRowCount: number;
  readonly now?: Date;
}

export interface CompletenessResult {
  readonly status: DataStatus;
  readonly requested: LocalDateRange;
  readonly covered: LocalDateRange | null;
  /** Sub-ranges of `requested` we hold no data for. */
  readonly missingRanges: readonly LocalDateRange[];
  readonly gaps: readonly GapState[];
  /** Human-readable explanation, safe to surface in an API response. */
  readonly reason: string | null;
  /** True when the provider is currently erroring or backed off. */
  readonly providerDegraded: boolean;
}

function intersect(a: LocalDateRange, b: LocalDateRange): LocalDateRange | null {
  const from = a.from > b.from ? a.from : b.from;
  const to = a.to < b.to ? a.to : b.to;
  return diffLocalDays(from, to) >= 0 ? { from, to } : null;
}

/** Removes `holes` from `range`, returning what is left, in order. */
function subtractRanges(
  range: LocalDateRange,
  holes: readonly LocalDateRange[],
): LocalDateRange[] {
  let remaining: LocalDateRange[] = [range];
  for (const hole of holes) {
    const next: LocalDateRange[] = [];
    for (const piece of remaining) {
      const overlap = intersect(piece, hole);
      if (overlap === null) {
        next.push(piece);
        continue;
      }
      if (diffLocalDays(piece.from, overlap.from) > 0) {
        next.push({ from: piece.from, to: addLocalDays(overlap.from, -1) });
      }
      if (diffLocalDays(overlap.to, piece.to) > 0) {
        next.push({ from: addLocalDays(overlap.to, 1), to: piece.to });
      }
    }
    remaining = next;
  }
  return remaining;
}

export function resolveCompleteness(input: CompletenessInput): CompletenessResult {
  const now = input.now ?? new Date();
  const { requested, integration, coverage } = input;

  const providerDegraded =
    integration !== null &&
    (integration.consecutiveFailures > 0 ||
      (integration.backoffUntil !== null && integration.backoffUntil.getTime() > now.getTime()));

  const base = {
    requested,
    covered: null,
    missingRanges: [requested],
    gaps: [],
    providerDegraded,
  } as const;

  // Whether we HOLD data is a separate question from whether we could sync
  // more of it right now. This matters: when a token is revoked or GitHub is
  // down, previously synced rows are still valid and must still be served.
  // Treating "not configured" as "no data" would throw away real history.
  const hasCoverage =
    coverage !== null &&
    coverage.earliestSyncedDate !== null &&
    coverage.latestSyncedDate !== null;

  if (!hasCoverage) {
    if (integration === null || !integration.configured) {
      return {
        ...base,
        status: "NOT_CONFIGURED",
        reason: "This provider has no credentials or handle configured.",
      };
    }
    if (integration.lastSuccessfulSyncAt === null || coverage === null) {
      return {
        ...base,
        status: providerDegraded ? "PROVIDER_UNAVAILABLE" : "NEVER_SYNCED",
        reason: providerDegraded
          ? "This provider has never completed a sync and is currently failing."
          : "This provider has not synced yet, so no history is available.",
      };
    }
    return {
      ...base,
      status: "NEVER_SYNCED",
      reason: "No synced date range has been recorded for this capability yet.",
    };
  }

  // Non-null from here on: hasCoverage proved both ends are present.
  if (coverage === null || coverage.earliestSyncedDate === null || coverage.latestSyncedDate === null) {
    return { ...base, status: "NEVER_SYNCED", reason: "No synced range recorded." };
  }

  const covered: LocalDateRange = {
    from: coverage.earliestSyncedDate,
    to: coverage.latestSyncedDate,
  };

  const overlap = intersect(requested, covered);
  if (overlap === null) {
    return {
      ...base,
      covered,
      status: "NO_DATA",
      reason:
        coverage.historyLimitReason ??
        `No data is held for this range. Coverage runs ${covered.from} to ${covered.to}.`,
    };
  }

  // Treat the uncovered edges of the requested range, plus any recorded gap, as
  // holes. Only unresolved gaps count - a filled one is no longer missing.
  const unresolvedGaps = input.gaps.filter(
    (gap) => intersect(requested, { from: gap.startDate, to: gap.endDate }) !== null,
  );

  // What we actually hold inside the requested range: the covered overlap,
  // less any unresolved gap. Then missing is the requested range minus that.
  // Computing it this way (rather than unioning holes) guarantees the result
  // is non-overlapping and ordered even when gaps overlap each other or the
  // coverage edges.
  const gapRanges: LocalDateRange[] = unresolvedGaps.map((gap) => ({
    from: gap.startDate,
    to: gap.endDate,
  }));
  const availableRanges = subtractRanges(overlap, gapRanges);
  const missingRanges = subtractRanges(requested, availableRanges);

  if (missingRanges.length > 0) {
    return {
      requested,
      covered,
      status: "PARTIAL",
      missingRanges,
      gaps: unresolvedGaps,
      reason:
        coverage.historyLimitReason ??
        "Part of this range has not been synced; totals are a lower bound.",
      providerDegraded,
    };
  }

  return {
    requested,
    covered,
    status: input.observedRowCount > 0 ? "OK" : "NO_ACTIVITY",
    missingRanges: [],
    gaps: [],
    reason:
      input.observedRowCount > 0
        ? null
        : "This range is fully synced and genuinely contains no activity.",
    providerDegraded,
  };
}

/**
 * The guard rail. Returns the aggregate only when the status makes a number
 * truthful; otherwise null. Call this instead of returning a raw count.
 */
export function asNumberOrNull(status: DataStatus, value: number): number | null {
  return STATUSES_WITH_TRUSTWORTHY_ZERO.has(status) ? value : null;
}

/**
 * For PARTIAL ranges a sum is still useful, but only if it is labelled. This
 * returns the value with an explicit lower-bound marker instead of pretending
 * it is complete.
 */
export interface QualifiedNumber {
  readonly value: number | null;
  readonly isLowerBound: boolean;
  readonly status: DataStatus;
}

export function qualifyNumber(status: DataStatus, value: number): QualifiedNumber {
  if (STATUSES_WITH_TRUSTWORTHY_ZERO.has(status)) {
    return { value, isLowerBound: false, status };
  }
  if (status === "PARTIAL") {
    return { value, isLowerBound: true, status };
  }
  return { value: null, isLowerBound: false, status };
}
