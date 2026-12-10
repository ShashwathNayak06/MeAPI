/**
 * Per-day coverage state: the difference between "you did nothing", "we did
 * not look", "we looked but cannot prove absence", and "that day has not
 * happened yet".
 *
 * ---------------------------------------------------------------------------
 * WHY TWO DATE RANGES ARE NEEDED
 * ---------------------------------------------------------------------------
 * A coverage row carries two different claims, and answering "was this day a
 * verified zero?" needs both:
 *
 *   earliest/latestSyncedDate - where data WAS FOUND
 *   sweptFrom/sweptTo         - where we LOOKED
 *
 * They differ. A Codeforces `submissions` sync that swept 2026-09-10..today
 * and found submissions from 2026-01-19 to 2026-09-06 has an observed range
 * partly outside its swept window. A day in October has no submissions - and
 * because October was swept, that absence is a MEASUREMENT. A day in 2025 also
 * has no submissions, but it was never looked at, so that absence is nothing.
 *
 * ---------------------------------------------------------------------------
 * POSITIVE EVIDENCE IS RELIABLE; NEGATIVE EVIDENCE NEEDS EXHAUSTIVENESS
 * ---------------------------------------------------------------------------
 * This is the asymmetry that governs the whole module. Seeing a submission
 * PROVES the day was active, whatever else is missing. NOT seeing one proves
 * inactivity only if the source could have shown us everything.
 *
 * LeetCode cannot. `recentAcSubmissionList` serves at most the 20 most recent
 * accepted submissions, so a day inside its observed range with no stored
 * submission may simply have had its submissions pushed out of the window by
 * later ones. Its observed range therefore establishes that activity HAPPENED
 * on certain days and nothing at all about the days in between. Treating that
 * range as exhaustive - which this module did until now - manufactures
 * verified zeros out of a 20-entry cap.
 *
 * So each capability declares whether it can establish ABSENCE, derived from
 * its own recorded limitations. A capability that cannot will report OBSERVED
 * for a day with activity and UNKNOWN for a day without - never
 * VERIFIED_ZERO.
 *
 * ---------------------------------------------------------------------------
 * COMPLETENESS IS A PROPERTY OF A METRIC, NOT OF A PROVIDER
 * ---------------------------------------------------------------------------
 * "GitHub is covered" is not a statement this system can make. What it can say
 * is "commits to the default branch of synced repositories are covered from X
 * to Y" - which is exhaustive for THAT metric and says nothing about commits
 * on other branches, or about any other GitHub activity. Every measure is
 * therefore named narrowly and carries its own coverage and its own
 * limitations; nothing here aggregates to a provider-level "complete".
 */
import { diffLocalDays, type LocalDate } from "../lib/time.ts";

/**
 * What is known about one metric on one day.
 *
 * `qualifyingActivity` is deliberately independent of this: whether something
 * happened and whether we can see the whole day are different questions, and a
 * heatmap needs both (requirement 3).
 */
export type DayCoverage =
  /** Fully covered by every contributing capability, and activity was seen. */
  | "OBSERVED"
  /**
   * Fully covered by capabilities that can establish absence, and the
   * measurement is zero. A real, citable measurement.
   */
  | "VERIFIED_ZERO"
  /** Some contributing capabilities cover this day and some do not. */
  | "PARTIAL"
  /**
   * No contributing capability can speak for this day. Not zero - unknown.
   * Also used where a capability looked but cannot prove absence.
   */
  | "UNKNOWN"
  /**
   * The date has not happened yet.
   *
   * Distinct from UNKNOWN on purpose: a future date is not missing data and
   * must not dilute a coverage percentage or interrupt a streak. Asking for a
   * calendar year in March means 9 months of dates that nobody failed to
   * collect (requirement 1).
   */
  | "FUTURE";

/**
 * Limitation codes that make a capability unable to establish ABSENCE.
 *
 * Each of these means "the provider showed us a subset and we cannot tell
 * which subset", so a day with no rows is unknowable rather than empty.
 * Codes NOT in this list restrict what the metric MEANS without making it
 * non-exhaustive: DEFAULT_BRANCH_ONLY narrows `github.commits` to the default
 * branch, and within that narrower definition the sweep really is complete.
 */
export const ABSENCE_DESTROYING_LIMITATIONS: readonly string[] = [
  // At most 20 recent accepted submissions, no cursor. A day inside the
  // observed range may have lost its submissions to later ones, so its
  // emptiness is unknowable.
  "RECENT_ONLY_NO_BACKFILL",
  // A search slice hit the provider's result cap, so the slice is truncated
  // and the rows not returned are unknowable.
  "SEARCH_WINDOW_SATURATED",
];

/**
 * Limitations that are coverage caveats but do NOT destroy absence, with the
 * reason each one is safe. Listed explicitly so the distinction is reviewable
 * rather than implicit in the absence of a string.
 *
 *   DEFAULT_BRANCH_ONLY          - narrows what `github.commits` MEANS. Within
 *     that narrower definition the sweep is exhaustive, so a swept day with no
 *     commits really had no default-branch commits.
 *   PRIVATE_ACTIVITY_NOT_ITEMISED - the calendar count is complete; only the
 *     itemisation is missing, and no measure here depends on itemising it.
 *   PROVIDER_ZERO_FILLS_HISTORY  - WakaTime does zero-fill unattributable
 *     dates, but the adapter already clamps the walk to the account's own
 *     first day and DROPS zero days it cannot attribute (D39). Every WakaTime
 *     row that reaches the database is therefore attributable, so a stored 0
 *     is a measurement. Treating this as absence-destroying would discard the
 *     very measured zeros D35 exists to preserve - double-counting one
 *     protection and losing real data to it.
 *   PLAN_RESTRICTED / PROVIDER_STILL_COMPUTING / PROVIDER_TIMEZONE_MISMATCH -
 *     bound or qualify the window, and the window is already respected.
 */
export const COVERAGE_CAVEAT_ONLY_LIMITATIONS: readonly string[] = [
  "DEFAULT_BRANCH_ONLY",
  "PRIVATE_ACTIVITY_NOT_ITEMISED",
  "PROVIDER_ZERO_FILLS_HISTORY",
  "PLAN_RESTRICTED",
  "PROVIDER_STILL_COMPUTING",
  "PROVIDER_TIMEZONE_MISMATCH",
  "PROVIDER_HISTORY_RESTRICTED",
];

/** One capability's coverage, as the resolver needs it. */
export interface CapabilityWindow {
  readonly provider: string;
  readonly capability: string;
  readonly observedFrom: LocalDate | null;
  readonly observedTo: LocalDate | null;
  readonly sweptFrom: LocalDate | null;
  readonly sweptTo: LocalDate | null;
  /** Unresolved gaps, as [from, to] inclusive ranges. */
  readonly gaps: ReadonlyArray<{ from: LocalDate; to: LocalDate }>;
  /** Limitation codes recorded against this capability. */
  readonly limitations: readonly string[];
  /**
   * Whether a day with no rows can be read as a measured zero.
   *
   * False when any recorded limitation appears in
   * ABSENCE_DESTROYING_LIMITATIONS. Derived rather than stored so a newly
   * recorded limitation takes effect immediately.
   */
  readonly canEstablishAbsence: boolean;
}

/** Derives `canEstablishAbsence` from a capability's limitation codes. */
export function canEstablishAbsence(limitations: readonly string[]): boolean {
  return !limitations.some((code) => ABSENCE_DESTROYING_LIMITATIONS.includes(code));
}

/** Inclusive range test on YYYY-MM-DD strings, which sort lexicographically. */
function within(date: LocalDate, from: LocalDate | null, to: LocalDate | null): boolean {
  if (from === null || to === null) return false;
  return diffLocalDays(from, date) >= 0 && diffLocalDays(date, to) >= 0;
}

/**
 * Per-capability verdict.
 *
 * EXAMINED means the day was looked at AND absence would be provable.
 * SEEN_BUT_NOT_EXHAUSTIVE means the day falls in a range we read, but the
 * source cannot rule out activity it did not show us.
 */
type SingleState = "EXAMINED" | "SEEN_BUT_NOT_EXHAUSTIVE" | "NOT_COVERED";

function stateFor(window: CapabilityWindow, date: LocalDate): SingleState {
  // An unresolved gap is an explicit statement that this stretch is missing,
  // and it outranks both ranges: we looked, and we know we failed to get it.
  for (const gap of window.gaps) {
    if (within(date, gap.from, gap.to)) return "NOT_COVERED";
  }

  const inSwept = within(date, window.sweptFrom, window.sweptTo);
  // Inside the observed range but outside any recorded sweep. This happens for
  // history a provider served in one call without a requested window (the
  // Codeforces full submission list): data demonstrably exists across the
  // range, so the range was effectively examined.
  const inObserved = within(date, window.observedFrom, window.observedTo);

  if (!inSwept && !inObserved) return "NOT_COVERED";
  return window.canEstablishAbsence ? "EXAMINED" : "SEEN_BUT_NOT_EXHAUSTIVE";
}

/**
 * Combines the capabilities contributing to one metric on one day.
 *
 * Positive evidence wins: if activity was seen, the day is OBSERVED even when
 * a contributing capability is non-exhaustive, because seeing a submission
 * cannot be undone by not seeing others. Absence is only VERIFIED_ZERO when
 * every contributing capability both covers the day and could have proved the
 * absence.
 */
export function resolveDayCoverage(
  windows: readonly CapabilityWindow[],
  date: LocalDate,
  qualifyingActivity: boolean,
  today: LocalDate,
): DayCoverage {
  // A date that has not happened is not missing data.
  if (diffLocalDays(date, today) < 0) return "FUTURE";

  if (windows.length === 0) return qualifyingActivity ? "OBSERVED" : "UNKNOWN";

  let examined = 0;
  let seenNotExhaustive = 0;
  for (const window of windows) {
    const state = stateFor(window, date);
    if (state === "EXAMINED") examined += 1;
    else if (state === "SEEN_BUT_NOT_EXHAUSTIVE") seenNotExhaustive += 1;
  }

  // Activity observed is activity observed, whatever the coverage around it.
  if (qualifyingActivity) {
    return examined + seenNotExhaustive === windows.length ? "OBSERVED" : "PARTIAL";
  }

  if (examined === windows.length) return "VERIFIED_ZERO";
  if (examined + seenNotExhaustive === 0) return "UNKNOWN";
  // Some capabilities examined the day and some could not prove absence: the
  // day is partly known, and the zero is not citable.
  return examined > 0 ? "PARTIAL" : "UNKNOWN";
}

/**
 * The union of swept and observed ranges, for reporting the bounds an
 * analytics answer is actually valid over.
 */
export function coveredBounds(
  windows: readonly CapabilityWindow[],
): { from: LocalDate | null; to: LocalDate | null } {
  const froms: LocalDate[] = [];
  const tos: LocalDate[] = [];
  for (const window of windows) {
    for (const value of [window.sweptFrom, window.observedFrom]) {
      if (value !== null) froms.push(value);
    }
    for (const value of [window.sweptTo, window.observedTo]) {
      if (value !== null) tos.push(value);
    }
  }
  froms.sort();
  tos.sort();
  return { from: froms[0] ?? null, to: tos[tos.length - 1] ?? null };
}

/**
 * Historical days that no contributing capability covers, as ranges.
 *
 * Future dates are excluded: they are not gaps in collection.
 */
export function unknownRanges(
  windows: readonly CapabilityWindow[],
  eachDate: readonly LocalDate[],
  today: LocalDate,
): Array<{ from: LocalDate; to: LocalDate }> {
  const out: Array<{ from: LocalDate; to: LocalDate }> = [];
  let runStart: LocalDate | null = null;
  let runEnd: LocalDate | null = null;

  for (const date of eachDate) {
    if (diffLocalDays(date, today) < 0) continue; // future
    const unknown =
      windows.length === 0 ||
      windows.every((window) => stateFor(window, date) === "NOT_COVERED");
    if (unknown) {
      if (runStart === null) runStart = date;
      runEnd = date;
    } else if (runStart !== null && runEnd !== null) {
      out.push({ from: runStart, to: runEnd });
      runStart = null;
      runEnd = null;
    }
  }
  if (runStart !== null && runEnd !== null) out.push({ from: runStart, to: runEnd });
  return out;
}

/** Distinct limitation codes across the given capabilities. */
export function limitationCodes(windows: readonly CapabilityWindow[]): string[] {
  return [...new Set(windows.flatMap((window) => window.limitations))].sort();
}
