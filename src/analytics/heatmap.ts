/**
 * The unified activity heatmap.
 *
 * ---------------------------------------------------------------------------
 * UNITS STAY SEPARATE (requirement 3)
 * ---------------------------------------------------------------------------
 * Every day returns a set of NAMED, SEPARATELY UNITED measures - commits
 * (count), submissions (count), coding time (seconds) - and never a combined
 * score. Adding 3 commits, 5 submissions and 7200 seconds produces 7208 of
 * nothing: the sum has no unit, no interpretation, and changes meaning
 * entirely if someone codes for an extra hour. GitHub's own green squares get
 * away with one unit because they only ever count contributions.
 *
 * `qualifyingActivity` is the only cross-metric field, and it is a BOOLEAN -
 * "did any qualifying thing happen" - not a magnitude. That is a defensible
 * union; a weighted sum would not be.
 *
 * ---------------------------------------------------------------------------
 * EVERY DAY CARRIES ITS OWN COVERAGE
 * ---------------------------------------------------------------------------
 * A blank cell is ambiguous, so no cell is blank. Each day reports OBSERVED,
 * VERIFIED_ZERO, PARTIAL or UNKNOWN per metric group, resolved from the swept
 * and observed windows plus unresolved gaps - see day-coverage.ts. A day with
 * no rows inside a swept window is a measured zero; the same day outside it is
 * unknown, and the two render differently by construction.
 */
import type { PrismaClient } from "../db/client.ts";
import { diffLocalDays, type LocalDate } from "../lib/time.ts";
import { coveredBounds, limitationCodes, unknownRanges, type DayCoverage } from "./day-coverage.ts";
import { buildDaySeries, MEASURES, type Measure } from "./day-series.ts";
import type { Visibility } from "./visibility.ts";

/** Hard cap. A heatmap is a calendar view, not a bulk export. */
export const MAX_HEATMAP_DAYS = 732; // two calendar years, leap-safe

export { MEASURES as HEATMAP_MEASURES };
export type { Measure as HeatmapMeasure };

export interface HeatmapDay {
  readonly date: string;
  readonly measures: Record<string, number>;
  readonly coverage: Record<string, DayCoverage>;
  readonly qualifyingActivity: boolean;
  readonly overallCoverage: DayCoverage;
  /** ACTIVE / INACTIVE / UNKNOWN / FUTURE - the streak-grade verdict. */
  readonly state: string;
}

export interface HeatmapResult {
  readonly from: string;
  readonly to: string;
  // Mutable on purpose: these cross into a Zod-inferred response type, and a
  // readonly array is not assignable to that mutable one.
  readonly days: HeatmapDay[];
  readonly measures: Array<{
    key: string;
    unit: string;
    label: string;
    zeroMeans: string;
  }>;
  readonly totals: Record<string, number>;
  readonly summary: {
    readonly daysInRange: number;
    readonly daysObserved: number;
    readonly daysVerifiedZero: number;
    readonly daysPartial: number;
    readonly daysUnknown: number;
    readonly daysFuture: number;
    readonly daysWithActivity: number;
    readonly coverageStatesPartitionTheRange: true;
    readonly coveredFrom: string | null;
    readonly coveredTo: string | null;
    readonly unknownRanges: Array<{ from: string; to: string }>;
    readonly limitations: string[];
  };
  readonly unitsAreNotComparable: true;
}

export class HeatmapRangeError extends Error {
  constructor(days: number) {
    super(
      `The requested range spans ${days} days; the maximum is ${MAX_HEATMAP_DAYS}. ` +
        `A heatmap is a calendar view - use /activity for bulk history.`,
    );
    this.name = "HeatmapRangeError";
  }
}

export async function queryHeatmap(
  prisma: PrismaClient,
  visibility: Visibility,
  range: { from: LocalDate; to: LocalDate },
  timeZone: string,
  now: Date,
): Promise<HeatmapResult> {
  const span = diffLocalDays(range.from, range.to) + 1;
  if (span <= 0 || span > MAX_HEATMAP_DAYS) throw new HeatmapRangeError(span);

  const series = await buildDaySeries(prisma, visibility, range, timeZone, now);
  const bounds = coveredBounds(series.windows);

  let daysObserved = 0;
  let daysVerifiedZero = 0;
  let daysPartial = 0;
  let daysUnknown = 0;
  let daysFuture = 0;
  let daysWithActivity = 0;
  for (const day of series.days) {
    if (day.qualifyingActivity) daysWithActivity += 1;
    switch (day.overallCoverage) {
      case "OBSERVED": daysObserved += 1; break;
      case "VERIFIED_ZERO": daysVerifiedZero += 1; break;
      case "PARTIAL": daysPartial += 1; break;
      case "FUTURE": daysFuture += 1; break;
      default: daysUnknown += 1;
    }
  }

  return {
    from: range.from,
    to: range.to,
    days: series.days.map((day) => ({
      date: day.date,
      measures: day.measures,
      coverage: day.coverage,
      qualifyingActivity: day.qualifyingActivity,
      overallCoverage: day.overallCoverage,
      state: day.state,
    })),
    measures: series.measures.map((measure) => ({
      key: measure.key,
      unit: measure.unit,
      label: measure.label,
      zeroMeans: measure.zeroMeans,
    })),
    totals: series.totals,
    summary: {
      daysInRange: series.days.length,
      daysObserved,
      daysVerifiedZero,
      daysPartial,
      daysUnknown,
      daysFuture,
      daysWithActivity,
      coverageStatesPartitionTheRange: true,
      coveredFrom: bounds.from,
      coveredTo: bounds.to,
      unknownRanges: unknownRanges(series.windows, series.days.map((d) => d.date), series.today),
      limitations: limitationCodes(series.windows),
    },
    unitsAreNotComparable: true,
  };
}
