/**
 * Per-day coverage state: the difference between "you did nothing" and "we
 * did not look".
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
 * They differ. A Codeforces `submissions` sync that swept 2026-01-01..today
 * and found submissions from 2026-01-19 to 2026-09-06 has an observed range of
 * 8 months inside a swept window of 11. A day in October has no submissions -
 * and because October was swept, that absence is a MEASUREMENT. A day in 2025
 * also has no submissions, but it was never looked at, so that absence is
 * nothing at all.
 *
 * Phase 4 could not tell these apart: it stored only one range. Collapsing
 * them would force a choice between calling unlooked days zero (inventing
 * measurements) or calling measured days unknown (discarding them). Both are
 * wrong, so both ranges are stored.
 */
import { diffLocalDays, type LocalDate } from "../lib/time.ts";

/**
 * What is known about one metric on one day.
 *
 * `qualifyingActivity` is deliberately independent of `coverage`: whether
 * something happened and whether we can see the whole day are different
 * questions, and a heatmap needs both (requirement 3).
 */
export type DayCoverage =
  /** Fully covered by every contributing capability. */
  | "OBSERVED"
  /** Fully covered, and the measurement is zero. */
  | "VERIFIED_ZERO"
  /** Some contributing capabilities cover this day and some do not. */
  | "PARTIAL"
  /** No contributing capability covers this day. Not zero - unknown. */
  | "UNKNOWN";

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
}

/** Inclusive range test on YYYY-MM-DD strings, which sort lexicographically. */
function within(date: LocalDate, from: LocalDate | null, to: LocalDate | null): boolean {
  if (from === null || to === null) return false;
  return diffLocalDays(from, date) >= 0 && diffLocalDays(date, to) >= 0;
}

/** Per-capability verdict, before combining across a metric group. */
type SingleState = "COVERED" | "NOT_COVERED";

function stateFor(window: CapabilityWindow, date: LocalDate): SingleState {
  // An unresolved gap is an explicit statement that this stretch is missing,
  // and it outranks both ranges: we looked, and we know we failed to get it.
  for (const gap of window.gaps) {
    if (within(date, gap.from, gap.to)) return "NOT_COVERED";
  }
  // Swept means looked at, which is what makes an absence a measurement.
  if (within(date, window.sweptFrom, window.sweptTo)) return "COVERED";
  // Inside the observed range but outside any recorded sweep. This happens for
  // history a provider served in one call without a requested window (the
  // Codeforces full submission list, say): data demonstrably exists across the
  // range, so the range was effectively examined.
  if (within(date, window.observedFrom, window.observedTo)) return "COVERED";
  return "NOT_COVERED";
}

/**
 * Combines the capabilities that contribute to one metric on one day.
 *
 * The combination is deliberately pessimistic about coverage and honest about
 * activity: if half the contributing capabilities cover the day, the day is
 * PARTIAL even when activity was seen, because the figure for that day is a
 * lower bound rather than a count.
 */
export function resolveDayCoverage(
  windows: readonly CapabilityWindow[],
  date: LocalDate,
  qualifyingActivity: boolean,
): DayCoverage {
  if (windows.length === 0) return "UNKNOWN";

  let covered = 0;
  for (const window of windows) {
    if (stateFor(window, date) === "COVERED") covered += 1;
  }

  if (covered === 0) return "UNKNOWN";
  if (covered < windows.length) return "PARTIAL";
  return qualifyingActivity ? "OBSERVED" : "VERIFIED_ZERO";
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
  return {
    from: froms[0] ?? null,
    to: tos[tos.length - 1] ?? null,
  };
}

/**
 * Days in `[from, to]` that no contributing capability covers.
 *
 * Returned as ranges rather than a day list so a year-long query reports
 * "2026-01-01..2026-09-13 unknown" instead of 256 separate entries.
 */
export function unknownRanges(
  windows: readonly CapabilityWindow[],
  /** The dates of the requested range, in order, from eachLocalDate(). */
  eachDate: readonly LocalDate[],
): Array<{ from: LocalDate; to: LocalDate }> {
  const out: Array<{ from: LocalDate; to: LocalDate }> = [];
  let runStart: LocalDate | null = null;
  let runEnd: LocalDate | null = null;

  for (const date of eachDate) {
    const unknown = windows.every((window) => stateFor(window, date) === "NOT_COVERED");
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
