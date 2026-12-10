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
import type { Provider } from "../generated/prisma/enums.ts";
import {
  dbDateToLocalDate,
  diffLocalDays,
  eachLocalDate,
  localDateToDbDate,
  type LocalDate,
} from "../lib/time.ts";
import {
  coveredBounds,
  resolveDayCoverage,
  unknownRanges,
  type CapabilityWindow,
  type DayCoverage,
} from "./day-coverage.ts";
import { activityVisibilityWhere, type Visibility } from "./visibility.ts";

/** Hard cap. A heatmap is a calendar view, not a bulk export. */
export const MAX_HEATMAP_DAYS = 732; // two calendar years, leap-safe

export interface HeatmapMeasure {
  readonly key: string;
  readonly unit: "count" | "seconds";
  readonly label: string;
  /** Capabilities whose coverage decides this measure's day state. */
  readonly capabilities: ReadonlyArray<{ provider: Provider; capability: string }>;
}

/**
 * The measures, each with the capabilities that decide whether a day is
 * covered. Listing them explicitly is what lets a day be PARTIAL rather than
 * silently treating one provider's coverage as everyone's.
 */
export const HEATMAP_MEASURES: readonly HeatmapMeasure[] = [
  {
    key: "github.commits",
    unit: "count",
    label: "Commits authored, from the default branch of synced repositories",
    capabilities: [{ provider: "GITHUB", capability: "commits" }],
  },
  {
    key: "github.pull_requests",
    unit: "count",
    label: "Pull requests opened",
    capabilities: [{ provider: "GITHUB", capability: "pull_requests" }],
  },
  {
    key: "codeforces.submissions",
    unit: "count",
    label: "Codeforces submissions, accepted or not",
    capabilities: [{ provider: "CODEFORCES", capability: "submissions" }],
  },
  {
    key: "codeforces.accepted",
    unit: "count",
    label: "Codeforces accepted submissions",
    capabilities: [{ provider: "CODEFORCES", capability: "submissions" }],
  },
  {
    key: "leetcode.accepted_observed",
    unit: "count",
    label:
      "LeetCode accepted submissions OBSERVED locally - a 20-entry window, " +
      "never a lifetime count",
    capabilities: [{ provider: "LEETCODE", capability: "recent_submissions" }],
  },
  {
    key: "contests.participated",
    unit: "count",
    label: "Contests entered, across Codeforces and LeetCode",
    capabilities: [
      { provider: "CODEFORCES", capability: "contests" },
      { provider: "LEETCODE", capability: "contests" },
    ],
  },
  {
    key: "wakatime.coding_seconds",
    unit: "seconds",
    label: "Editor-tracked coding time. Not a productivity measure",
    capabilities: [{ provider: "WAKATIME", capability: "daily_summaries" }],
  },
];

export interface HeatmapDay {
  readonly date: string;
  /** Measure key -> value. Absent keys are outside the visible providers. */
  readonly measures: Record<string, number>;
  /** Measure key -> per-day coverage state. */
  readonly coverage: Record<string, DayCoverage>;
  /**
   * Whether any QUALIFYING activity occurred: a commit, pull request, issue,
   * submission, contest, or non-zero coding time. Deliberately excludes
   * profile syncs, metadata enrichment and snapshot writes - those are
   * MeAPI's activity, not the owner's (requirement 4).
   */
  readonly qualifyingActivity: boolean;
  /** The weakest coverage across the measures present. */
  readonly overallCoverage: DayCoverage;
}

export interface HeatmapResult {
  readonly from: string;
  readonly to: string;
  // Mutable on purpose: these cross into a Zod-inferred response type,
  // and a readonly array is not assignable to that mutable one (same
  // reason as ResponseMeta.definitions in http/meta.ts).
  readonly days: HeatmapDay[];
  readonly measures: Array<{ key: string; unit: string; label: string }>;
  readonly totals: Record<string, number>;
  readonly summary: {
    readonly daysInRange: number;
    /**
     * The four coverage states, which partition `daysInRange` exactly.
     * `daysWithActivity` is ORTHOGONAL to these and is not part of the
     * partition: a day can have activity and still be PARTIAL, because
     * something happened and some other provider cannot speak for that date.
     */
    readonly daysObserved: number;
    readonly daysVerifiedZero: number;
    readonly daysPartial: number;
    readonly daysUnknown: number;
    readonly daysWithActivity: number;
    readonly coverageStatesPartitionTheRange: true;
    readonly coveredFrom: string | null;
    readonly coveredTo: string | null;
    readonly unknownRanges: Array<{ from: string; to: string }>;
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

/** Loads the coverage windows and unresolved gaps the resolver needs. */
export async function loadCapabilityWindows(
  prisma: PrismaClient,
  visibility: Visibility,
): Promise<Map<string, CapabilityWindow>> {
  const providers = [...visibility.providers];
  if (providers.length === 0) return new Map();

  const [coverage, gaps] = await Promise.all([
    prisma.providerCoverage.findMany({ where: { provider: { in: providers } } }),
    prisma.coverageGap.findMany({
      where: { provider: { in: providers }, resolvedAt: null },
    }),
  ]);

  const map = new Map<string, CapabilityWindow>();
  for (const row of coverage) {
    const key = `${row.provider}:${row.capability}`;
    map.set(key, {
      provider: row.provider,
      capability: row.capability,
      observedFrom:
        row.earliestSyncedDate === null ? null : dbDateToLocalDate(row.earliestSyncedDate),
      observedTo:
        row.latestSyncedDate === null ? null : dbDateToLocalDate(row.latestSyncedDate),
      sweptFrom: row.sweptFrom === null ? null : dbDateToLocalDate(row.sweptFrom),
      sweptTo: row.sweptTo === null ? null : dbDateToLocalDate(row.sweptTo),
      gaps: gaps
        .filter((gap) => gap.provider === row.provider && gap.capability === row.capability)
        .map((gap) => ({
          from: dbDateToLocalDate(gap.startDate),
          to: dbDateToLocalDate(gap.endDate),
        })),
    });
  }
  return map;
}

export async function queryHeatmap(
  prisma: PrismaClient,
  visibility: Visibility,
  range: { from: LocalDate; to: LocalDate },
): Promise<HeatmapResult> {
  const span = diffLocalDays(range.from, range.to) + 1;
  if (span <= 0) {
    throw new HeatmapRangeError(span);
  }
  if (span > MAX_HEATMAP_DAYS) throw new HeatmapRangeError(span);

  const allowed = new Set(visibility.providers);
  const measures = HEATMAP_MEASURES.filter((measure) =>
    measure.capabilities.some((entry) => allowed.has(entry.provider)),
  );

  const dbFrom = localDateToDbDate(range.from);
  const dbTo = localDateToDbDate(range.to);

  // Each query is a single indexed GROUP BY. Visibility is in the WHERE clause
  // of every one of them, so no aggregate is ever computed over a row the key
  // may not see (requirement 12).
  const [events, cfSubmissions, codingDays] = await Promise.all([
    // Commits, pull requests, issues, accepted problems, contests - all live
    // in activity_events, which is indexed on (is_private, local_date).
    allowed.size === 0
      ? []
      : prisma.activityEvent.groupBy({
          by: ["localDate", "provider", "type"],
          where: {
            ...activityVisibilityWhere(visibility),
            localDate: { gte: dbFrom, lte: dbTo },
          },
          _count: { _all: true },
          _sum: { quantity: true },
        }),
    // Total Codeforces submissions are NOT in activity_events: only accepted
    // ones are projected as `problem_solved`. The verdict distribution lives in
    // problem_submissions, so total-vs-accepted comes from there.
    allowed.has("CODEFORCES")
      ? prisma.problemSubmission.groupBy({
          by: ["localDate", "isAccepted"],
          where: { provider: "CODEFORCES", localDate: { gte: dbFrom, lte: dbTo } },
          _count: { _all: true },
        })
      : [],
    // Coding seconds come from the authoritative daily summary, which stores a
    // measured 0 for a day with no coding - the row that makes VERIFIED_ZERO
    // distinguishable from UNKNOWN.
    allowed.has("WAKATIME")
      ? prisma.codingDaySummary.findMany({
          where: { provider: "WAKATIME", date: { gte: dbFrom, lte: dbTo } },
          select: { date: true, totalSeconds: true },
        })
      : [],
  ]);

  // ---- index the aggregates by date -------------------------------------
  const byDate = new Map<string, Record<string, number>>();
  const bump = (date: string, key: string, value: number): void => {
    const row = byDate.get(date) ?? {};
    row[key] = (row[key] ?? 0) + value;
    byDate.set(date, row);
  };

  for (const row of events) {
    const date = dbDateToLocalDate(row.localDate);
    const count = row._count._all;
    if (row.provider === "GITHUB" && row.type === "commit") bump(date, "github.commits", count);
    if (row.provider === "GITHUB" && row.type === "pull_request") {
      bump(date, "github.pull_requests", count);
    }
    if (row.provider === "LEETCODE" && row.type === "problem_solved") {
      bump(date, "leetcode.accepted_observed", count);
    }
    if (row.type === "contest") bump(date, "contests.participated", count);
    // Codeforces `problem_solved` is covered by the submissions query below,
    // which distinguishes accepted from total; counting it here too would
    // double the accepted figure.
  }
  for (const row of cfSubmissions) {
    const date = dbDateToLocalDate(row.localDate);
    bump(date, "codeforces.submissions", row._count._all);
    if (row.isAccepted) bump(date, "codeforces.accepted", row._count._all);
  }
  for (const row of codingDays) {
    bump(dbDateToLocalDate(row.date), "wakatime.coding_seconds", row.totalSeconds);
  }

  // ---- resolve coverage per day per measure ------------------------------
  const windows = await loadCapabilityWindows(prisma, visibility);
  const windowsFor = (measure: HeatmapMeasure): CapabilityWindow[] =>
    measure.capabilities
      .filter((entry) => allowed.has(entry.provider))
      .map((entry) => windows.get(`${entry.provider}:${entry.capability}`))
      .filter((window): window is CapabilityWindow => window !== undefined);

  const dates = eachLocalDate(range.from, range.to);
  const totals: Record<string, number> = {};
  const days: HeatmapDay[] = [];

  let daysWithActivity = 0;
  let daysObserved = 0;
  let daysVerifiedZero = 0;
  let daysPartial = 0;
  let daysUnknown = 0;

  for (const date of dates) {
    const row = byDate.get(date) ?? {};
    const dayMeasures: Record<string, number> = {};
    const dayCoverage: Record<string, DayCoverage> = {};
    let qualifying = false;

    for (const measure of measures) {
      const value = row[measure.key] ?? 0;
      dayMeasures[measure.key] = value;
      totals[measure.key] = (totals[measure.key] ?? 0) + value;
      if (value > 0) qualifying = true;
      dayCoverage[measure.key] = resolveDayCoverage(windowsFor(measure), date, value > 0);
    }

    // Rolled up across measures. A MIXED day is PARTIAL, not UNKNOWN: if
    // commits are covered and pull requests are not, the honest summary is
    // "some of this day is known", and collapsing that to UNKNOWN would throw
    // away a measurement we actually hold. Only a day where NOTHING is covered
    // is unknown.
    const states = measures.map((measure) => dayCoverage[measure.key] ?? "UNKNOWN");
    const known = states.filter((state) => state !== "UNKNOWN");
    let overall: DayCoverage;
    if (measures.length === 0 || known.length === 0) {
      overall = "UNKNOWN";
    } else if (known.length < states.length || known.includes("PARTIAL")) {
      overall = "PARTIAL";
    } else {
      overall = known.includes("OBSERVED") ? "OBSERVED" : "VERIFIED_ZERO";
    }
    // A day where something happened is OBSERVED even if another measure is
    // only partly covered - but the partial flag still wins for the cell, so
    // the figure is read as a lower bound.
    if (qualifying) daysWithActivity += 1;
    if (overall === "OBSERVED") daysObserved += 1;
    if (overall === "VERIFIED_ZERO") daysVerifiedZero += 1;
    if (overall === "PARTIAL") daysPartial += 1;
    if (overall === "UNKNOWN") daysUnknown += 1;

    days.push({
      date,
      measures: dayMeasures,
      coverage: dayCoverage,
      qualifyingActivity: qualifying,
      overallCoverage: overall,
    });
  }

  const allWindows = measures.flatMap(windowsFor);
  const bounds = coveredBounds(allWindows);

  return {
    from: range.from,
    to: range.to,
    days,
    measures: measures.map((measure) => ({
      key: measure.key,
      unit: measure.unit,
      label: measure.label,
    })),
    totals,
    summary: {
      daysInRange: dates.length,
      daysObserved,
      daysVerifiedZero,
      daysPartial,
      daysUnknown,
      daysWithActivity,
      coverageStatesPartitionTheRange: true,
      coveredFrom: bounds.from,
      coveredTo: bounds.to,
      unknownRanges: unknownRanges(allWindows, dates),
    },
    unitsAreNotComparable: true,
  };
}
