/**
 * Streaks, with uncertainty reported rather than hidden.
 *
 * ---------------------------------------------------------------------------
 * THE THREE RULES
 * ---------------------------------------------------------------------------
 * 1. POSITIVE EVIDENCE EXTENDS A STREAK. A known qualifying activity makes a
 *    day active no matter how incomplete every other provider is that day.
 *    Seeing a commit cannot be undone by not seeing a LeetCode submission.
 *
 * 2. AN UNKNOWN DAY DOES NOT BREAK A STREAK, BUT IT DOES END CERTAINTY. It is
 *    not inactivity - we simply cannot say. A streak that runs into one is
 *    reported as a LOWER BOUND with `exact: false`, never silently truncated
 *    (which under-reports) and never silently bridged (which invents activity).
 *
 * 3. ONLY A VERIFIED ZERO BREAKS A STREAK. Every contributing measure must
 *    both cover the day and be capable of proving absence. LeetCode can never
 *    prove absence - its 20-entry window means a day with nothing stored may
 *    simply have lost its submissions - so LeetCode alone can never end a
 *    streak.
 *
 * ---------------------------------------------------------------------------
 * TODAY IS NOT A BROKEN STREAK
 * ---------------------------------------------------------------------------
 * Today is incomplete by construction: the day is not over, so "no activity
 * yet" is not "no activity". A current streak that ran through yesterday
 * therefore continues, with `includesToday: false` saying so. Treating today
 * as a zero would reset every streak at local midnight and report a 0-day
 * streak to anyone who checks before starting work.
 *
 * ---------------------------------------------------------------------------
 * WHY THE LONGEST STREAK IS A LOWER BOUND
 * ---------------------------------------------------------------------------
 * A "longest ever" claim needs exhaustive history, and this system does not
 * have it: GitHub is swept from 2026-09-10, LeetCode can never prove absence
 * at all, WakaTime starts at its account creation. So the longest streak is
 * reported over the OBSERVED window with `exact: false` and the reason, rather
 * than as a lifetime record. Claiming a lifetime maximum from partial history
 * would be the single most misleading number this API could produce.
 */
import { addLocalDays, diffLocalDays, type LocalDate } from "../lib/time.ts";
import { limitationCodes, type CapabilityWindow } from "./day-coverage.ts";
import type { DayRow, DaySeries } from "./day-series.ts";

export interface StreakSpan {
  readonly length: number;
  readonly from: LocalDate | null;
  readonly to: LocalDate | null;
  /**
   * Whether the length is exact.
   *
   * False when the span is bounded by an UNKNOWN day rather than by a verified
   * zero, which means the real streak may be longer.
   */
  readonly exact: boolean;
  /** True when `length` is a floor, not the answer. */
  readonly isLowerBound: boolean;
  readonly uncertainty: string | null;
}

export interface StreakReport {
  readonly scope: string;
  readonly label: string;
  readonly current: StreakSpan & {
    readonly includesToday: boolean;
    readonly todayNote: string | null;
  };
  readonly longest: StreakSpan;
  readonly activeDays: {
    readonly thisWeek: number;
    readonly thisMonth: number;
    readonly thisYear: number;
    readonly inObservedWindow: number;
    readonly unknownDaysInWindow: number;
    readonly note: string;
  };
  readonly window: {
    readonly from: LocalDate;
    readonly to: LocalDate;
    readonly observedFrom: LocalDate | null;
    readonly observedTo: LocalDate | null;
  };
  readonly limitations: string[];
  /** What a zero on this scope's measures does and does not prove. */
  readonly absenceCaveats: string[];
}

const NO_DATA: StreakSpan = {
  length: 0,
  from: null,
  to: null,
  exact: false,
  isLowerBound: false,
  uncertainty: "No day in the observed window can be classified.",
};

/**
 * Walks backwards from today to find the current streak.
 *
 * Returns a lower bound when the walk is stopped by an UNKNOWN day or by
 * running out of series rather than by a verified zero.
 */
function currentStreak(days: readonly DayRow[], today: LocalDate): {
  span: StreakSpan;
  includesToday: boolean;
  todayNote: string | null;
} {
  const byDate = new Map(days.map((day) => [day.date, day]));
  const todayRow = byDate.get(today);

  // Today contributes only if it already has activity; its absence of activity
  // is meaningless because the day is not over.
  const includesToday = todayRow?.state === "ACTIVE";
  const todayNote =
    todayRow === undefined
      ? null
      : includesToday
        ? null
        : "Today has no qualifying activity YET. The day is still in progress, " +
          "so it neither extends nor breaks the streak; the streak below runs " +
          "through yesterday.";

  let cursor: LocalDate = includesToday ? today : addLocalDays(today, -1);
  let length = 0;
  let last: LocalDate | null = null;
  let first: LocalDate | null = null;
  let stoppedBy: "VERIFIED_ZERO" | "UNKNOWN" | "OUT_OF_RANGE" = "OUT_OF_RANGE";

  for (;;) {
    const row = byDate.get(cursor);
    if (row === undefined) {
      stoppedBy = "OUT_OF_RANGE";
      break;
    }
    if (row.state === "ACTIVE") {
      length += 1;
      if (last === null) last = cursor;
      first = cursor;
      cursor = addLocalDays(cursor, -1);
      continue;
    }
    stoppedBy = row.state === "INACTIVE" ? "VERIFIED_ZERO" : "UNKNOWN";
    break;
  }

  const exact = stoppedBy === "VERIFIED_ZERO";
  return {
    span: {
      length,
      from: first,
      to: last,
      exact,
      isLowerBound: !exact && length > 0,
      uncertainty: exact
        ? null
        : stoppedBy === "UNKNOWN"
          ? `The day before ${first ?? cursor} cannot be classified - no ` +
            `contributing source can prove whether activity happened - so this ` +
            `streak may extend further back. ${length} is a floor, not the answer.`
          : `The series begins at the start of the observed window, so the ` +
            `streak may extend before it. ${length} is a floor.`,
    },
    includesToday,
    todayNote,
  };
}

/**
 * Longest run of ACTIVE days in the series.
 *
 * A run bounded on either side by an UNKNOWN day is a lower bound: the true
 * run might be longer. A run bounded by verified zeros on both sides is exact.
 */
function longestStreak(days: readonly DayRow[]): StreakSpan {
  let best: { length: number; from: LocalDate; to: LocalDate; exact: boolean } | null = null;
  let runLength = 0;
  let runStart: LocalDate | null = null;
  let boundedBefore = false;

  const finish = (endIndex: number, boundedAfter: boolean): void => {
    if (runLength === 0 || runStart === null) return;
    const to = days[endIndex]?.date;
    if (to === undefined) return;
    const exact = boundedBefore && boundedAfter;
    if (best === null || runLength > best.length || (runLength === best.length && exact && !best.exact)) {
      best = { length: runLength, from: runStart, to, exact };
    }
  };

  for (let index = 0; index < days.length; index += 1) {
    const day = days[index];
    if (day === undefined) continue;
    if (day.state === "ACTIVE") {
      if (runLength === 0) {
        runStart = day.date;
        // A run is bounded before it only if the preceding day is a verified
        // zero. The start of the series is not a boundary - it is a horizon.
        boundedBefore = index > 0 && days[index - 1]?.state === "INACTIVE";
      }
      runLength += 1;
      continue;
    }
    finish(index - 1, day.state === "INACTIVE");
    runLength = 0;
    runStart = null;
  }
  // A run still open at the end of the series is unbounded after it.
  finish(days.length - 1, false);

  if (best === null) {
    return {
      ...NO_DATA,
      uncertainty: "No active day was observed in this window.",
    };
  }
  const found: { length: number; from: LocalDate; to: LocalDate; exact: boolean } = best;
  return {
    length: found.length,
    from: found.from,
    to: found.to,
    exact: found.exact,
    isLowerBound: !found.exact,
    uncertainty: found.exact
      ? null
      : "This run is bounded by at least one day that cannot be classified, " +
        "so the real run may be longer. It is also the longest OBSERVED run, " +
        "not a lifetime record: historical coverage is incomplete.",
  };
}

export interface StreakInput {
  readonly scope: string;
  readonly label: string;
  readonly series: DaySeries;
  /** Filter applied to decide which measures count for this scope. */
  readonly measureKeys?: readonly string[];
  readonly weekStart: LocalDate;
  readonly monthStart: LocalDate;
  readonly yearStart: LocalDate;
}

/**
 * Re-derives each day's state from a subset of measures.
 *
 * Needed for per-provider streaks: the unified series rolls every measure
 * together, but "GitHub streak" must ignore Codeforces entirely rather than
 * inherit its coverage.
 */
function restrict(series: DaySeries, measureKeys: readonly string[]): DayRow[] {
  const keys = new Set(measureKeys);
  const measures = series.measures.filter((measure) => keys.has(measure.key));
  if (measures.length === 0) {
    return series.days.map((day) => ({ ...day, state: "UNKNOWN" as const }));
  }
  return series.days.map((day) => {
    const states = measures.map((measure) => day.coverage[measure.key] ?? "UNKNOWN");
    if (states.every((state) => state === "FUTURE")) {
      return { ...day, state: "FUTURE" as const, qualifyingActivity: false };
    }
    const qualifying = measures.some((measure) => (day.measures[measure.key] ?? 0) > 0);
    const allVerifiedZero = states.every((state) => state === "VERIFIED_ZERO");
    const state: DayRow["state"] = qualifying
      ? "ACTIVE"
      : allVerifiedZero
        ? "INACTIVE"
        : "UNKNOWN";
    return { ...day, state, qualifyingActivity: qualifying };
  });
}

export function computeStreak(input: StreakInput): StreakReport {
  const days =
    input.measureKeys === undefined
      ? [...input.series.days]
      : restrict(input.series, input.measureKeys);

  const measures =
    input.measureKeys === undefined
      ? input.series.measures
      : input.series.measures.filter((measure) => input.measureKeys?.includes(measure.key));

  const windows: CapabilityWindow[] = input.series.windows.filter((window) =>
    measures.some((measure) =>
      measure.capabilities.some(
        (entry) => entry.provider === window.provider && entry.capability === window.capability,
      ),
    ),
  );

  const current = currentStreak(days, input.series.today);
  const longest = longestStreak(days);

  const countActive = (from: LocalDate): number =>
    days.filter((day) => day.state === "ACTIVE" && diffLocalDays(from, day.date) >= 0).length;

  // Future days are excluded from both counts: they are not unknown data.
  const historical = days.filter((day) => day.state !== "FUTURE");

  const observedFroms = windows
    .map((window) => window.sweptFrom ?? window.observedFrom)
    .filter((value): value is LocalDate => value !== null)
    .sort();
  const observedTos = windows
    .map((window) => window.sweptTo ?? window.observedTo)
    .filter((value): value is LocalDate => value !== null)
    .sort();

  return {
    scope: input.scope,
    label: input.label,
    current: { ...current.span, includesToday: current.includesToday, todayNote: current.todayNote },
    longest,
    activeDays: {
      thisWeek: countActive(input.weekStart),
      thisMonth: countActive(input.monthStart),
      thisYear: countActive(input.yearStart),
      inObservedWindow: historical.filter((day) => day.state === "ACTIVE").length,
      unknownDaysInWindow: historical.filter((day) => day.state === "UNKNOWN").length,
      note:
        "Active days are days with POSITIVE evidence of qualifying activity. " +
        "Unknown days are counted separately and are not inactivity. Future " +
        "dates are excluded from both.",
    },
    window: {
      from: input.series.from,
      to: input.series.to,
      observedFrom: observedFroms[0] ?? null,
      observedTo: observedTos[observedTos.length - 1] ?? null,
    },
    limitations: limitationCodes(windows),
    absenceCaveats: measures.map((measure) => `${measure.key}: ${measure.zeroMeans}`),
  };
}
