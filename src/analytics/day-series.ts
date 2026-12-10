/**
 * The per-day activity series that the heatmap, the streak engine and the
 * trend endpoints all read.
 *
 * One builder rather than three: a streak that disagrees with the heatmap it
 * is drawn beside is worse than either on its own, and three copies of "which
 * rows count as activity" would drift apart on the first change. It is also
 * the N+1 guard - the whole range is loaded with a fixed number of indexed
 * GROUP BY queries regardless of how many days are asked for.
 *
 * Visibility is applied in the WHERE clause of every query here, so no caller
 * can compute a number over a row the key may not see.
 */
import type { PrismaClient } from "../db/client.ts";
import type { Provider } from "../generated/prisma/enums.ts";
import {
  dbDateToLocalDate,
  eachLocalDate,
  localDateToDbDate,
  todayLocalDate,
  type LocalDate,
} from "../lib/time.ts";
import {
  canEstablishAbsence,
  resolveDayCoverage,
  type CapabilityWindow,
  type DayCoverage,
} from "./day-coverage.ts";
import { activityVisibilityWhere, type Visibility } from "./visibility.ts";

/**
 * A named measure, its unit, and the capabilities whose coverage decides
 * whether a day can speak for it.
 *
 * Listing the capabilities explicitly is what makes completeness a property of
 * the METRIC rather than of the provider: `github.commits` is complete exactly
 * when the `commits` capability covers the day, and that says nothing about
 * pull requests, issues, or branches other than the default one.
 */
export interface Measure {
  readonly key: string;
  readonly unit: "count" | "seconds";
  readonly label: string;
  /** What a VERIFIED_ZERO on this measure does and does not assert. */
  readonly zeroMeans: string;
  readonly capabilities: ReadonlyArray<{ provider: Provider; capability: string }>;
  /** Whether this measure counts as qualifying personal activity. */
  readonly qualifying: boolean;
}

export const MEASURES: readonly Measure[] = [
  {
    key: "github.commits",
    unit: "count",
    label: "Commits authored to the default branch of synced repositories",
    zeroMeans:
      "No commits to the DEFAULT BRANCH of synced repositories that day. It " +
      "does NOT mean no GitHub activity: commits on other branches, reviews, " +
      "comments and private activity GitHub only aggregates are all outside " +
      "this metric.",
    capabilities: [{ provider: "GITHUB", capability: "commits" }],
    qualifying: true,
  },
  {
    key: "github.pull_requests",
    unit: "count",
    label: "Pull requests opened",
    zeroMeans: "No pull requests opened that day in synced repositories.",
    capabilities: [{ provider: "GITHUB", capability: "pull_requests" }],
    qualifying: true,
  },
  {
    key: "github.issues",
    unit: "count",
    label: "Issues opened",
    zeroMeans: "No issues opened that day in synced repositories.",
    capabilities: [{ provider: "GITHUB", capability: "issues" }],
    qualifying: true,
  },
  {
    key: "codeforces.submissions",
    unit: "count",
    label: "Codeforces submissions, accepted or not",
    zeroMeans:
      "No Codeforces submissions that day. Codeforces serves the complete " +
      "submission list, so this absence is exhaustive for the platform.",
    capabilities: [{ provider: "CODEFORCES", capability: "submissions" }],
    qualifying: true,
  },
  {
    key: "codeforces.accepted",
    unit: "count",
    label: "Codeforces accepted submissions",
    zeroMeans: "No accepted Codeforces submissions that day.",
    capabilities: [{ provider: "CODEFORCES", capability: "submissions" }],
    qualifying: true,
  },
  {
    key: "leetcode.accepted_observed",
    unit: "count",
    label: "LeetCode accepted submissions OBSERVED locally",
    zeroMeans:
      "NOTHING. LeetCode serves at most the 20 most recent accepted " +
      "submissions, so a day with none stored may simply have had its " +
      "submissions pushed out of that window. This measure can prove activity " +
      "happened; it can never prove it did not.",
    capabilities: [{ provider: "LEETCODE", capability: "recent_submissions" }],
    qualifying: true,
  },
  {
    key: "contests.participated",
    unit: "count",
    label: "Contests entered, across Codeforces and LeetCode",
    zeroMeans: "No contest entered that day on either platform.",
    capabilities: [
      { provider: "CODEFORCES", capability: "contests" },
      { provider: "LEETCODE", capability: "contests" },
    ],
    qualifying: true,
  },
  {
    key: "wakatime.coding_seconds",
    unit: "seconds",
    label: "Editor-tracked coding time. Not a productivity measure",
    zeroMeans:
      "No editor activity was reported that day. Thinking, reviewing, " +
      "pairing and work in untracked editors all register as zero.",
    capabilities: [{ provider: "WAKATIME", capability: "daily_summaries" }],
    qualifying: true,
  },
];

export interface DayRow {
  readonly date: LocalDate;
  /** Measure key -> value. Only measures the key may see are present. */
  readonly measures: Record<string, number>;
  /** Measure key -> coverage state for that measure on that day. */
  readonly coverage: Record<string, DayCoverage>;
  /** Whether any qualifying activity was OBSERVED. Positive evidence only. */
  readonly qualifyingActivity: boolean;
  /**
   * The day's rolled-up state.
   *
   * ACTIVE requires positive evidence. INACTIVE requires every contributing
   * measure to be a citable VERIFIED_ZERO. Anything else is UNKNOWN, and a
   * date that has not happened is FUTURE.
   */
  readonly state: "ACTIVE" | "INACTIVE" | "UNKNOWN" | "FUTURE";
  readonly overallCoverage: DayCoverage;
}

export interface DaySeries {
  readonly from: LocalDate;
  readonly to: LocalDate;
  readonly today: LocalDate;
  readonly days: readonly DayRow[];
  readonly measures: readonly Measure[];
  readonly totals: Record<string, number>;
  readonly windows: readonly CapabilityWindow[];
}

/** Loads coverage windows, gaps and limitations for the visible providers. */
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
    const limitations = parseLimitationCodes(row.limitations);
    map.set(`${row.provider}:${row.capability}`, {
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
      limitations,
      canEstablishAbsence: canEstablishAbsence(limitations),
    });
  }
  return map;
}

function parseLimitationCodes(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const entry of value) {
    if (entry !== null && typeof entry === "object") {
      const code = (entry as Record<string, unknown>)["code"];
      if (typeof code === "string") out.push(code);
    }
  }
  return out;
}

/**
 * Builds the series for a date range.
 *
 * Query count is fixed: three grouped queries plus two coverage reads, however
 * many days are requested.
 */
export async function buildDaySeries(
  prisma: PrismaClient,
  visibility: Visibility,
  range: { from: LocalDate; to: LocalDate },
  timeZone: string,
  now: Date,
): Promise<DaySeries> {
  const today = todayLocalDate(timeZone, now);
  const allowed = new Set(visibility.providers);
  const measures = MEASURES.filter((measure) =>
    measure.capabilities.some((entry) => allowed.has(entry.provider)),
  );

  const dbFrom = localDateToDbDate(range.from);
  const dbTo = localDateToDbDate(range.to);

  const [events, cfSubmissions, codingDays] = await Promise.all([
    allowed.size === 0
      ? []
      : prisma.activityEvent.groupBy({
          by: ["localDate", "provider", "type"],
          where: {
            ...activityVisibilityWhere(visibility),
            localDate: { gte: dbFrom, lte: dbTo },
          },
          _count: { _all: true },
        }),
    // Total Codeforces submissions are not in activity_events - only accepted
    // ones are projected - so total-vs-accepted comes from the source table.
    allowed.has("CODEFORCES")
      ? prisma.problemSubmission.groupBy({
          by: ["localDate", "isAccepted"],
          where: { provider: "CODEFORCES", localDate: { gte: dbFrom, lte: dbTo } },
          _count: { _all: true },
        })
      : [],
    // The authoritative daily summary, which stores a measured 0 for a day
    // with no coding - the row that makes VERIFIED_ZERO possible at all.
    allowed.has("WAKATIME")
      ? prisma.codingDaySummary.findMany({
          where: { provider: "WAKATIME", date: { gte: dbFrom, lte: dbTo } },
          select: { date: true, totalSeconds: true },
        })
      : [],
  ]);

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
    if (row.provider === "GITHUB" && row.type === "issue") bump(date, "github.issues", count);
    if (row.provider === "LEETCODE" && row.type === "problem_solved") {
      bump(date, "leetcode.accepted_observed", count);
    }
    if (row.type === "contest") bump(date, "contests.participated", count);
  }
  for (const row of cfSubmissions) {
    const date = dbDateToLocalDate(row.localDate);
    bump(date, "codeforces.submissions", row._count._all);
    if (row.isAccepted) bump(date, "codeforces.accepted", row._count._all);
  }
  for (const row of codingDays) {
    bump(dbDateToLocalDate(row.date), "wakatime.coding_seconds", row.totalSeconds);
  }

  const windowMap = await loadCapabilityWindows(prisma, visibility);
  const windowsFor = (measure: Measure): CapabilityWindow[] =>
    measure.capabilities
      .filter((entry) => allowed.has(entry.provider))
      .map((entry) => windowMap.get(`${entry.provider}:${entry.capability}`))
      .filter((window): window is CapabilityWindow => window !== undefined);

  const dates = eachLocalDate(range.from, range.to);
  const totals: Record<string, number> = {};
  const days: DayRow[] = [];

  for (const date of dates) {
    const row = byDate.get(date) ?? {};
    const dayMeasures: Record<string, number> = {};
    const dayCoverage: Record<string, DayCoverage> = {};
    let qualifying = false;

    for (const measure of measures) {
      const value = row[measure.key] ?? 0;
      dayMeasures[measure.key] = value;
      totals[measure.key] = (totals[measure.key] ?? 0) + value;
      if (value > 0 && measure.qualifying) qualifying = true;
      dayCoverage[measure.key] = resolveDayCoverage(
        windowsFor(measure),
        date,
        value > 0,
        today,
      );
    }

    const states = measures.map((measure) => dayCoverage[measure.key] ?? "UNKNOWN");
    const future = states.length > 0 && states.every((state) => state === "FUTURE");
    const known = states.filter((state) => state !== "UNKNOWN" && state !== "FUTURE");

    let overall: DayCoverage;
    if (future) overall = "FUTURE";
    else if (measures.length === 0 || known.length === 0) overall = "UNKNOWN";
    else if (known.length < states.filter((s) => s !== "FUTURE").length || known.includes("PARTIAL")) {
      overall = "PARTIAL";
    } else overall = known.includes("OBSERVED") ? "OBSERVED" : "VERIFIED_ZERO";

    // The day's state for streaks and active-day counts.
    //
    // ACTIVE on positive evidence alone - a known qualifying activity makes
    // the day active no matter how incomplete the rest of the picture is.
    // INACTIVE only when every contributing measure is a citable zero.
    let state: DayRow["state"];
    if (future) state = "FUTURE";
    else if (qualifying) state = "ACTIVE";
    else if (overall === "VERIFIED_ZERO") state = "INACTIVE";
    else state = "UNKNOWN";

    days.push({
      date,
      measures: dayMeasures,
      coverage: dayCoverage,
      qualifyingActivity: qualifying,
      state,
      overallCoverage: overall,
    });
  }

  return {
    from: range.from,
    to: range.to,
    today,
    days,
    measures,
    totals,
    windows: measures.flatMap(windowsFor),
  };
}

/** The measures belonging to one provider, for per-provider streaks. */
export function measuresForProvider(provider: Provider): Measure[] {
  return MEASURES.filter((measure) =>
    measure.capabilities.some((entry) => entry.provider === provider),
  );
}
