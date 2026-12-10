/**
 * Period trends and previous-period comparison.
 *
 * ---------------------------------------------------------------------------
 * FOUR KINDS OF CHANGE, NOT ONE
 * ---------------------------------------------------------------------------
 * A naive comparison returns one number and hides three different situations.
 * This module distinguishes them explicitly (requirement 4):
 *
 *   absolute      - current minus previous. Always meaningful when both are
 *                   known.
 *   percentage    - (current - previous) / previous. Meaningful only when the
 *                   baseline is non-zero AND both periods are fully covered.
 *   UNDEFINED_ZERO_BASELINE - previous is 0. Growth from zero has no
 *                   percentage; 0 -> 5 is not "infinite growth" or "+500%",
 *                   it is a start. `percentage` is null and the reason says so.
 *   UNKNOWN_COVERAGE        - one period contains days nothing can speak for,
 *                   so the comparison is between a measurement and a lower
 *                   bound. Reporting a crisp percentage there would be a lie
 *                   with two decimal places.
 *
 * ---------------------------------------------------------------------------
 * EQUIVALENT ELAPSED PERIODS
 * ---------------------------------------------------------------------------
 * Comparing 10 days of December against all 30 days of November reports a
 * collapse that did not happen. When the current period is incomplete, the
 * previous period is truncated to the SAME NUMBER OF ELAPSED DAYS, and the
 * response says it did so. The full-period figure is still reported alongside,
 * labelled, so nothing is hidden - but the comparison itself is like-for-like.
 */
import { addLocalDays, diffLocalDays, localDaysInclusive, type LocalDate } from "../lib/time.ts";
import type { DaySeries } from "./day-series.ts";

export type ChangeKind =
  | "EXACT"
  | "LOWER_BOUND_UNKNOWN_COVERAGE"
  | "UNDEFINED_ZERO_BASELINE"
  | "UNKNOWN";

export interface MeasureChange {
  readonly key: string;
  readonly unit: string;
  readonly current: number;
  readonly previous: number;
  readonly absolute: number;
  /** Null whenever a percentage would be undefined or misleading. */
  readonly percentage: number | null;
  readonly kind: ChangeKind;
  readonly note: string | null;
}

export interface PeriodBucket {
  readonly label: string;
  readonly from: string;
  readonly to: string;
  readonly measures: Record<string, number>;
  readonly activeDays: number;
  readonly unknownDays: number;
  readonly verifiedZeroDays: number;
  readonly futureDays: number;
  /** True when some day in the bucket cannot be classified. */
  readonly hasUnknownCoverage: boolean;
  readonly isPartial: boolean;
}

export type Granularity = "day" | "week" | "month";

/**
 * Buckets a day series by day, ISO week or calendar month.
 *
 * Bucket labels are the bucket's first date for days and weeks, and YYYY-MM
 * for months, so a consumer can sort them lexicographically.
 */
export function bucketSeries(
  series: DaySeries,
  granularity: Granularity,
  keyOf: (date: LocalDate) => { key: string; from: LocalDate; to: LocalDate },
): PeriodBucket[] {
  const buckets = new Map<string, { from: LocalDate; to: LocalDate; days: typeof series.days }>();
  const order: string[] = [];

  for (const day of series.days) {
    const { key, from, to } = keyOf(day.date);
    let bucket = buckets.get(key);
    if (bucket === undefined) {
      bucket = { from, to, days: [] as unknown as typeof series.days };
      buckets.set(key, bucket);
      order.push(key);
    }
    (bucket.days as unknown as Array<typeof day>).push(day);
  }

  return order.map((key) => {
    const bucket = buckets.get(key);
    const days = bucket?.days ?? [];
    const measures: Record<string, number> = {};
    for (const measure of series.measures) measures[measure.key] = 0;
    let activeDays = 0;
    let unknownDays = 0;
    let verifiedZeroDays = 0;
    let futureDays = 0;

    for (const day of days) {
      for (const measure of series.measures) {
        measures[measure.key] = (measures[measure.key] ?? 0) + (day.measures[measure.key] ?? 0);
      }
      if (day.state === "ACTIVE") activeDays += 1;
      else if (day.state === "UNKNOWN") unknownDays += 1;
      else if (day.state === "INACTIVE") verifiedZeroDays += 1;
      else futureDays += 1;
    }

    return {
      label: key,
      from: bucket?.from ?? series.from,
      to: bucket?.to ?? series.to,
      measures,
      activeDays,
      unknownDays,
      verifiedZeroDays,
      futureDays,
      hasUnknownCoverage: unknownDays > 0,
      // A bucket extending past today has not finished.
      isPartial: futureDays > 0 || (bucket !== undefined && diffLocalDays(series.today, bucket.to) > 0),
      ...(granularity === "day" ? {} : {}),
    };
  });
}

/** Sums one measure over a bucket list. */
function sum(buckets: readonly PeriodBucket[], key: string): number {
  return buckets.reduce((total, bucket) => total + (bucket.measures[key] ?? 0), 0);
}

function anyUnknown(buckets: readonly PeriodBucket[]): boolean {
  return buckets.some((bucket) => bucket.hasUnknownCoverage);
}

/**
 * Compares two already-bucketed periods, measure by measure.
 *
 * `currentHasUnknown`/`previousHasUnknown` are passed rather than inferred so
 * a caller comparing single aggregates (not buckets) can use the same rules.
 */
export function compareMeasures(
  measures: readonly { key: string; unit: string }[],
  current: Record<string, number>,
  previous: Record<string, number>,
  flags: { currentHasUnknown: boolean; previousHasUnknown: boolean },
): MeasureChange[] {
  return measures.map((measure) => {
    const now = current[measure.key] ?? 0;
    const before = previous[measure.key] ?? 0;
    const absolute = now - before;

    if (flags.currentHasUnknown || flags.previousHasUnknown) {
      return {
        key: measure.key,
        unit: measure.unit,
        current: now,
        previous: before,
        absolute,
        percentage: null,
        kind: "LOWER_BOUND_UNKNOWN_COVERAGE" as const,
        note:
          "One or both periods contain days no source can speak for, so these " +
          "figures are lower bounds and their difference is not a measured " +
          "change. A percentage here would be false precision.",
      };
    }

    if (before === 0) {
      return {
        key: measure.key,
        unit: measure.unit,
        current: now,
        previous: before,
        absolute,
        percentage: null,
        kind: "UNDEFINED_ZERO_BASELINE" as const,
        note:
          now === 0
            ? "Both periods are zero, so there is no change and no ratio."
            : "The baseline is zero, so percentage growth is undefined - not " +
              "infinite and not +100%. The absolute change is the real answer.",
      };
    }

    return {
      key: measure.key,
      unit: measure.unit,
      current: now,
      previous: before,
      absolute,
      percentage: Math.round((absolute / before) * 10000) / 100,
      kind: "EXACT" as const,
      note: null,
    };
  });
}

export interface ComparisonResult {
  readonly current: { from: string; to: string; label: string; isPartial: boolean };
  readonly previous: {
    from: string;
    to: string;
    label: string;
    truncatedToElapsed: boolean;
    fullPeriod: { from: string; to: string } | null;
  };
  readonly elapsedDays: number;
  readonly changes: MeasureChange[];
  readonly activeDays: MeasureChange;
  readonly comparisonNote: string;
}

/**
 * Builds the previous comparable period for a current one.
 *
 * When the current period is incomplete, the previous one is truncated to the
 * same number of ELAPSED days so the two are like-for-like, and the untruncated
 * bounds are reported beside it.
 */
export function previousComparablePeriod(
  current: { from: LocalDate; to: LocalDate },
  today: LocalDate,
  wholePrevious: { from: LocalDate; to: LocalDate },
): { from: LocalDate; to: LocalDate; truncated: boolean; elapsedDays: number } {
  // Truncation applies only while the CURRENT period is still running.
  //
  // A completed November (30 days) compared against October (31) must NOT be
  // truncated to 30: both periods are whole, and calendar months simply have
  // different lengths. Truncating there would silently drop 31 October.
  const stillRunning = diffLocalDays(today, current.to) > 0;
  const effectiveEnd = stillRunning ? today : current.to;
  const elapsedDays = Math.max(0, localDaysInclusive(current.from, effectiveEnd));

  if (!stillRunning) {
    return { ...wholePrevious, truncated: false, elapsedDays };
  }
  const wholeLength = localDaysInclusive(wholePrevious.from, wholePrevious.to);
  if (elapsedDays >= wholeLength) {
    return { ...wholePrevious, truncated: false, elapsedDays };
  }
  return {
    from: wholePrevious.from,
    to: addLocalDays(wholePrevious.from, elapsedDays - 1),
    truncated: true,
    elapsedDays,
  };
}

export function compareBuckets(
  series: { measures: readonly { key: string; unit: string }[]; today: LocalDate },
  currentBuckets: readonly PeriodBucket[],
  previousBuckets: readonly PeriodBucket[],
  periods: {
    current: { from: LocalDate; to: LocalDate; label: string; isPartial: boolean };
    previous: { from: LocalDate; to: LocalDate; label: string; truncated: boolean };
    wholePrevious: { from: LocalDate; to: LocalDate } | null;
    elapsedDays: number;
  },
): ComparisonResult {
  const currentTotals: Record<string, number> = {};
  const previousTotals: Record<string, number> = {};
  for (const measure of series.measures) {
    currentTotals[measure.key] = sum(currentBuckets, measure.key);
    previousTotals[measure.key] = sum(previousBuckets, measure.key);
  }

  const flags = {
    currentHasUnknown: anyUnknown(currentBuckets),
    previousHasUnknown: anyUnknown(previousBuckets),
  };

  const activeNow = currentBuckets.reduce((total, bucket) => total + bucket.activeDays, 0);
  const activeBefore = previousBuckets.reduce((total, bucket) => total + bucket.activeDays, 0);
  const [activeChange] = compareMeasures(
    [{ key: "activeDays", unit: "days" }],
    { activeDays: activeNow },
    { activeDays: activeBefore },
    flags,
  );

  return {
    current: {
      from: periods.current.from,
      to: periods.current.to,
      label: periods.current.label,
      isPartial: periods.current.isPartial,
    },
    previous: {
      from: periods.previous.from,
      to: periods.previous.to,
      label: periods.previous.label,
      truncatedToElapsed: periods.previous.truncated,
      fullPeriod: periods.wholePrevious,
    },
    elapsedDays: periods.elapsedDays,
    changes: compareMeasures(series.measures, currentTotals, previousTotals, flags),
    activeDays:
      activeChange ?? {
        key: "activeDays",
        unit: "days",
        current: activeNow,
        previous: activeBefore,
        absolute: activeNow - activeBefore,
        percentage: null,
        kind: "UNKNOWN",
        note: null,
      },
    comparisonNote: periods.previous.truncated
      ? `The current period is incomplete (${periods.elapsedDays} elapsed ` +
        `day(s)), so the previous period was truncated to the same number of ` +
        `days for a like-for-like comparison. Its full bounds are reported in ` +
        `previous.fullPeriod.`
      : "Both periods are the same length and are compared whole.",
  };
}
