/**
 * Period trends and previous-period comparison.
 *
 * ---------------------------------------------------------------------------
 * TWO DELTAS, NOT ONE
 * ---------------------------------------------------------------------------
 * Milestone B returned a single `absolute` field and labelled the whole
 * comparison a lower bound when coverage was incomplete. That conflated two
 * genuinely different quantities, and the field that survived was the
 * ambiguous one:
 *
 *   observedDelta - the difference between what was OBSERVED in each period.
 *                   Always computable, always true as far as it goes, and
 *                   always a difference of two lower bounds when coverage is
 *                   partial.
 *   exactDelta    - the change in the real quantity. Only available when BOTH
 *                   periods are exhaustively covered for that metric, because
 *                   only then is each period's figure the whole figure.
 *
 * Reporting `observedDelta: +3` as "the change" invites reading it as "you did
 * three more", when the honest statement is "three more were observed, and the
 * unobserved parts of either period could move that either way". So both are
 * returned, `exactDelta` is null when it cannot be known, and a percentage is
 * derived only from `exactDelta`.
 *
 * ---------------------------------------------------------------------------
 * COMPLETENESS IS EVALUATED PER METRIC
 * ---------------------------------------------------------------------------
 * This is the other half of the same bug. Milestone B computed one
 * `hasUnknownCoverage` flag across every measure, so LeetCode's inability to
 * prove absence - a permanent property of a 20-entry window - suppressed the
 * percentage on GitHub commits, Codeforces submissions and everything else.
 * Every comparison on real data came back LOWER_BOUND, which is useless
 * precision-theatre in the opposite direction: technically cautious, factually
 * unhelpful, and it hid the metrics that genuinely were exact.
 *
 * Coverage is now assessed independently for each measure over each period's
 * ELAPSED days. GitHub commits across a fully swept window are EXACT even
 * while `leetcode.accepted_observed` in the same response is not.
 *
 * ---------------------------------------------------------------------------
 * EQUIVALENT ELAPSED PERIODS
 * ---------------------------------------------------------------------------
 * Comparing 10 days of December against all 30 days of November reports a
 * collapse that did not happen. While the current period is still running the
 * previous one is truncated to the SAME NUMBER OF ELAPSED DAYS, with the full
 * bounds reported alongside. A COMPLETED period is never truncated, even when
 * calendar lengths differ: November against October is 30 vs 31 by nature, and
 * truncating there would silently drop 31 October.
 */
import { addLocalDays, diffLocalDays, localDaysInclusive, type LocalDate } from "../lib/time.ts";
import type { DayRow, DaySeries } from "./day-series.ts";

/**
 * Whether a metric's figure for a period is the whole figure.
 *
 * `elapsedDays` excludes dates that have not happened: a partial current
 * period is not "incompletely covered", it is incompletely ELAPSED, and those
 * are different claims.
 */
export interface MeasureCoverage {
  readonly elapsedDays: number;
  /** Days whose value is a measurement: OBSERVED or VERIFIED_ZERO. */
  readonly citableDays: number;
  /** Days nothing can speak for, or that a non-exhaustive source saw. */
  readonly uncitableDays: number;
  /** True when every elapsed day is citable, so the sum is the real total. */
  readonly complete: boolean;
}

export type ChangeKind =
  /** Both periods exhaustively covered; `exactDelta` and `percentage` are real. */
  | "EXACT"
  /** Both covered, but the baseline is 0 so no percentage exists. */
  | "EXACT_UNDEFINED_PERCENTAGE"
  /** A period has uncitable days; only `observedDelta` is available. */
  | "OBSERVED_ONLY_INCOMPLETE_COVERAGE";

export interface MeasureChange {
  readonly key: string;
  readonly unit: string;
  /** Observed sum for the current period. A lower bound when incomplete. */
  readonly current: number;
  readonly previous: number;
  /** Difference of the observed sums. Always present. */
  readonly observedDelta: number;
  /** The real change, or null when it cannot be known. */
  readonly exactDelta: number | null;
  /** Derived from `exactDelta` only, and null for a zero baseline. */
  readonly percentage: number | null;
  readonly kind: ChangeKind;
  readonly coverage: { current: MeasureCoverage; previous: MeasureCoverage };
  readonly note: string | null;
}

export interface PeriodBucket {
  readonly label: string;
  readonly from: string;
  readonly to: string;
  readonly measures: Record<string, number>;
  /** Per-measure completeness over this bucket's elapsed days. */
  readonly coverage: Record<string, MeasureCoverage>;
  readonly activeDays: number;
  readonly unknownDays: number;
  readonly verifiedZeroDays: number;
  readonly futureDays: number;
  /** True when ANY measure has an uncitable elapsed day. Per-metric detail
   *  lives in `coverage`; this is only a quick screen. */
  readonly hasUnknownCoverage: boolean;
  readonly isPartial: boolean;
}

export type Granularity = "day" | "week" | "month";

/** Citable means "this day's value for this measure is a measurement". */
function isCitable(state: string | undefined): boolean {
  return state === "OBSERVED" || state === "VERIFIED_ZERO";
}

/** Per-measure coverage for one set of days. */
export function measureCoverage(
  days: readonly DayRow[],
  measureKey: string,
): MeasureCoverage {
  let elapsed = 0;
  let citable = 0;
  for (const day of days) {
    const state = day.coverage[measureKey];
    // A date that has not happened is excluded entirely - it is not a
    // coverage failure.
    if (state === "FUTURE") continue;
    elapsed += 1;
    if (isCitable(state)) citable += 1;
  }
  return {
    elapsedDays: elapsed,
    citableDays: citable,
    uncitableDays: elapsed - citable,
    // An empty period is vacuously complete: there is nothing uncounted.
    complete: elapsed === citable,
  };
}

/** Aggregates a day list into one bucket. */
export function toBucket(
  label: string,
  from: LocalDate,
  to: LocalDate,
  days: readonly DayRow[],
  measures: readonly { key: string }[],
): PeriodBucket {
  const sums: Record<string, number> = {};
  const coverage: Record<string, MeasureCoverage> = {};
  for (const measure of measures) {
    sums[measure.key] = 0;
    coverage[measure.key] = measureCoverage(days, measure.key);
  }

  let activeDays = 0;
  let unknownDays = 0;
  let verifiedZeroDays = 0;
  let futureDays = 0;

  for (const day of days) {
    for (const measure of measures) {
      sums[measure.key] = (sums[measure.key] ?? 0) + (day.measures[measure.key] ?? 0);
    }
    if (day.state === "ACTIVE") activeDays += 1;
    else if (day.state === "UNKNOWN") unknownDays += 1;
    else if (day.state === "INACTIVE") verifiedZeroDays += 1;
    else futureDays += 1;
  }

  return {
    label,
    from,
    to,
    measures: sums,
    coverage,
    activeDays,
    unknownDays,
    verifiedZeroDays,
    futureDays,
    hasUnknownCoverage: measures.some((measure) => !(coverage[measure.key]?.complete ?? true)),
    isPartial: futureDays > 0,
  };
}

/**
 * Buckets a day series by day, ISO week or calendar month.
 *
 * Labels are the bucket's first date for days and weeks, and YYYY-MM for
 * months, so a consumer can sort them lexicographically.
 */
export function bucketSeries(
  series: DaySeries,
  _granularity: Granularity,
  keyOf: (date: LocalDate) => { key: string; from: LocalDate; to: LocalDate },
): PeriodBucket[] {
  const buckets = new Map<string, { from: LocalDate; to: LocalDate; days: DayRow[] }>();
  const order: string[] = [];

  for (const day of series.days) {
    const { key, from, to } = keyOf(day.date);
    let bucket = buckets.get(key);
    if (bucket === undefined) {
      bucket = { from, to, days: [] };
      buckets.set(key, bucket);
      order.push(key);
    }
    bucket.days.push(day);
  }

  return order.map((key) => {
    const bucket = buckets.get(key);
    const built = toBucket(
      key,
      bucket?.from ?? series.from,
      bucket?.to ?? series.to,
      bucket?.days ?? [],
      series.measures,
    );
    // A bucket whose end is past today has not finished, even if the series
    // was cut short before reaching those dates.
    const runsPastToday =
      bucket !== undefined && diffLocalDays(series.today, bucket.to) > 0;
    return runsPastToday ? { ...built, isPartial: true } : built;
  });
}

/**
 * Compares two buckets, measure by measure, with per-metric completeness.
 */
export function compareMeasures(
  measures: readonly { key: string; unit: string }[],
  current: PeriodBucket,
  previous: PeriodBucket,
): MeasureChange[] {
  return measures.map((measure) => {
    const now = current.measures[measure.key] ?? 0;
    const before = previous.measures[measure.key] ?? 0;
    const observedDelta = now - before;

    const currentCoverage =
      current.coverage[measure.key] ??
      { elapsedDays: 0, citableDays: 0, uncitableDays: 0, complete: false };
    const previousCoverage =
      previous.coverage[measure.key] ??
      { elapsedDays: 0, citableDays: 0, uncitableDays: 0, complete: false };

    const bothComplete = currentCoverage.complete && previousCoverage.complete;
    const coverage = { current: currentCoverage, previous: previousCoverage };

    if (!bothComplete) {
      return {
        key: measure.key,
        unit: measure.unit,
        current: now,
        previous: before,
        observedDelta,
        exactDelta: null,
        percentage: null,
        kind: "OBSERVED_ONLY_INCOMPLETE_COVERAGE" as const,
        coverage,
        note:
          `Only the OBSERVED difference is available. ` +
          `${currentCoverage.uncitableDays} of ${currentCoverage.elapsedDays} ` +
          `elapsed day(s) in the current period and ` +
          `${previousCoverage.uncitableDays} of ${previousCoverage.elapsedDays} ` +
          `in the previous one cannot be cited for this metric, so each total ` +
          `is a lower bound and their difference is not the real change.`,
      };
    }

    if (before === 0) {
      return {
        key: measure.key,
        unit: measure.unit,
        current: now,
        previous: before,
        observedDelta,
        // The DELTA is exact - both periods are fully covered. Only the ratio
        // is undefined, and conflating the two was the Milestone B mistake.
        exactDelta: observedDelta,
        percentage: null,
        kind: "EXACT_UNDEFINED_PERCENTAGE" as const,
        coverage,
        note:
          now === 0
            ? "Both periods are fully covered and both are zero: no change, and no ratio."
            : "The change is exact, but the baseline is zero so percentage " +
              "growth is undefined - not infinite and not +100%. Use exactDelta.",
      };
    }

    return {
      key: measure.key,
      unit: measure.unit,
      current: now,
      previous: before,
      observedDelta,
      exactDelta: observedDelta,
      percentage: Math.round((observedDelta / before) * 10000) / 100,
      kind: "EXACT" as const,
      coverage,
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
  readonly deltaSemantics: string;
}

/**
 * Builds the previous comparable period for a current one.
 *
 * Truncates only while the current period is still running; see the header.
 */
export function previousComparablePeriod(
  current: { from: LocalDate; to: LocalDate },
  today: LocalDate,
  wholePrevious: { from: LocalDate; to: LocalDate },
): { from: LocalDate; to: LocalDate; truncated: boolean; elapsedDays: number } {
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

/** Active days treated as a measure, so it gets the same honesty rules. */
function activeDaysAsChange(
  current: PeriodBucket,
  previous: PeriodBucket,
): MeasureChange {
  const observedDelta = current.activeDays - previous.activeDays;
  // An active-day count is citable only when every elapsed day in the period
  // could be classified - otherwise an unknown day might have been active.
  const currentCoverage: MeasureCoverage = {
    elapsedDays: current.activeDays + current.verifiedZeroDays + current.unknownDays,
    citableDays: current.activeDays + current.verifiedZeroDays,
    uncitableDays: current.unknownDays,
    complete: current.unknownDays === 0,
  };
  const previousCoverage: MeasureCoverage = {
    elapsedDays: previous.activeDays + previous.verifiedZeroDays + previous.unknownDays,
    citableDays: previous.activeDays + previous.verifiedZeroDays,
    uncitableDays: previous.unknownDays,
    complete: previous.unknownDays === 0,
  };
  const bothComplete = currentCoverage.complete && previousCoverage.complete;
  const coverage = { current: currentCoverage, previous: previousCoverage };

  if (!bothComplete) {
    return {
      key: "activeDays",
      unit: "days",
      current: current.activeDays,
      previous: previous.activeDays,
      observedDelta,
      exactDelta: null,
      percentage: null,
      kind: "OBSERVED_ONLY_INCOMPLETE_COVERAGE",
      coverage,
      note:
        "Some elapsed days cannot be classified, so each count is a floor: an " +
        "unknown day might have been active.",
    };
  }
  if (previous.activeDays === 0) {
    return {
      key: "activeDays",
      unit: "days",
      current: current.activeDays,
      previous: previous.activeDays,
      observedDelta,
      exactDelta: observedDelta,
      percentage: null,
      kind: "EXACT_UNDEFINED_PERCENTAGE",
      coverage,
      note: "The change is exact; the baseline is zero so there is no ratio.",
    };
  }
  return {
    key: "activeDays",
    unit: "days",
    current: current.activeDays,
    previous: previous.activeDays,
    observedDelta,
    exactDelta: observedDelta,
    percentage: Math.round((observedDelta / previous.activeDays) * 10000) / 100,
    kind: "EXACT",
    coverage,
    note: null,
  };
}

export function compareBuckets(
  series: { measures: readonly { key: string; unit: string }[] },
  current: PeriodBucket,
  previous: PeriodBucket,
  periods: {
    current: { from: LocalDate; to: LocalDate; label: string; isPartial: boolean };
    previous: { from: LocalDate; to: LocalDate; label: string; truncated: boolean };
    wholePrevious: { from: LocalDate; to: LocalDate } | null;
    elapsedDays: number;
  },
): ComparisonResult {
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
    changes: compareMeasures(series.measures, current, previous),
    activeDays: activeDaysAsChange(current, previous),
    comparisonNote: periods.previous.truncated
      ? `The current period is incomplete (${periods.elapsedDays} elapsed ` +
        `day(s)), so the previous period was truncated to the same number of ` +
        `days for a like-for-like comparison. Its full bounds are in ` +
        `previous.fullPeriod.`
      : "Both periods are compared whole.",
    deltaSemantics:
      "`observedDelta` is the difference between what was OBSERVED in each " +
      "period and is always present. `exactDelta` is the change in the real " +
      "quantity and is non-null only when BOTH periods are exhaustively " +
      "covered FOR THAT METRIC - coverage is assessed per metric, so GitHub " +
      "commits can be exact in the same response where LeetCode's 20-entry " +
      "window keeps its metric observed-only. `percentage` derives from " +
      "`exactDelta` alone.",
  };
}
