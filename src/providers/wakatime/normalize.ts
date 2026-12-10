/**
 * Pure normalisation for WakaTime.
 *
 * ---------------------------------------------------------------------------
 * SECONDS ARE CANONICAL
 * ---------------------------------------------------------------------------
 * Every duration is stored as an integer number of seconds and nothing else
 * (requirement 3). Hours and minutes are a presentation concern and are
 * computed at the edge, in the HTTP layer. WakaTime's own `text`/`digital`
 * strings are kept per day purely for display parity, never read back as
 * numbers.
 *
 * ---------------------------------------------------------------------------
 * DIMENSIONS ARE NOT ADDITIVE
 * ---------------------------------------------------------------------------
 * `languages`, `projects`, `editors`, `operating_systems` and `categories` are
 * five different *decompositions of the same seconds* (requirement 9). One
 * hour of TypeScript in VS Code on Windows in project "meapi" appears once in
 * each list. So:
 *
 *   - each dimension sums (approximately) to the day's grand total;
 *   - summing ACROSS dimensions multiplies the real figure by five;
 *   - the grand total is taken from `grand_total.total_seconds` and NEVER by
 *     adding breakdown entries together.
 *
 * `dimensionsAreAdditive` is false everywhere and the API says so in prose.
 *
 * ---------------------------------------------------------------------------
 * TIMEZONE: ALREADY-AGGREGATED DAYS CANNOT BE RE-BUCKETED
 * ---------------------------------------------------------------------------
 * WakaTime sums each day from 00:00 to 23:59 in the ACCOUNT's timezone and
 * gives us one number per local date. If the account zone is not
 * Asia/Kolkata, those boundaries are someone else's midnight - and there is no
 * way to re-cut the day from a total, because the per-second detail is gone
 * (requirement 7).
 *
 * Shifting the date by the zone offset would be the tempting mistake: it would
 * relabel an 00:00-23:59 America/New_York day as an Asia/Kolkata day, which is
 * simply a false statement about when the work happened. So the provider's own
 * `range.date` is stored verbatim, the zone it was aggregated in is stored
 * beside it, and a mismatch with APP_TIMEZONE is recorded as a coverage
 * limitation rather than silently corrected.
 */
import type { LocalDate } from "../../lib/time.ts";
import { isLocalDate } from "../../lib/time.ts";
import type { NormalizedBatch, NormalizedEvent } from "../types.ts";
import type {
  WakaAllTimePayload,
  WakaBreakdownEntry,
  WakaSummariesPayload,
  WakaSummaryDay,
  WakaUserPayload,
} from "./schemas.ts";

/** Must be an ActivityDomain enum value; TIME_TRACKING is the one. */
export const WAKATIME_DOMAIN = "TIME_TRACKING";

/** The five dimensions collected. Machines and dependencies are excluded. */
export const COLLECTED_DIMENSIONS = [
  "LANGUAGE",
  "PROJECT",
  "EDITOR",
  "OPERATING_SYSTEM",
  "CATEGORY",
] as const;

export type CollectedDimension = (typeof COLLECTED_DIMENSIONS)[number];

/**
 * Dimensions whose VALUES are sensitive by default (requirement 8).
 *
 * A project name is a name the owner chose, and it routinely leaks a client,
 * an employer or an unannounced product. It is stored (it is the owner's own
 * data) but gated behind a narrower scope on read, exactly as GitHub private
 * repository metadata is.
 */
export const RESTRICTED_DIMENSIONS: ReadonlySet<CollectedDimension> = new Set(["PROJECT"]);

export class WakaTimeProfileUnavailableError extends Error {
  constructor() {
    super(
      "WakaTime returned no user object. The token may be valid but scoped " +
        "without profile access; this is a configuration problem, not zero " +
        "coding activity.",
    );
    this.name = "WakaTimeProfileUnavailableError";
  }
}

// ---------------------------------------------------------------------------
// Profile
// ---------------------------------------------------------------------------

export interface WakaProfileRecord {
  readonly username: string | null;
  readonly displayName: string | null;
  readonly fullName: string | null;
  readonly website: string | null;
  readonly city: string | null;
  /** The zone WakaTime aggregates this account's days in. */
  readonly timezone: string | null;
  readonly createdAt: Date | null;
  /** Most recent heartbeat the provider has seen - the liveness signal. */
  readonly lastHeartbeatAt: Date | null;
  readonly lastPluginName: string | null;
  readonly plan: string | null;
  readonly hasPremiumFeatures: boolean | null;
}

export function normalizeProfile(payload: WakaUserPayload): WakaProfileRecord {
  const user = payload.data;
  // An empty object is not a user; treat it as a configuration failure rather
  // than a profile full of nulls.
  if (user.username == null && user.display_name == null && user.timezone == null) {
    throw new WakaTimeProfileUnavailableError();
  }
  return {
    username: user.username ?? null,
    displayName: user.display_name ?? null,
    fullName: user.full_name ?? null,
    website: user.website ?? null,
    city: user.city?.name ?? null,
    timezone: user.timezone ?? null,
    createdAt: parseInstant(user.created_at),
    lastHeartbeatAt: parseInstant(user.last_heartbeat_at),
    lastPluginName: user.last_plugin_name ?? null,
    plan: user.plan ?? null,
    hasPremiumFeatures: user.has_premium_features ?? null,
  };
}

// ---------------------------------------------------------------------------
// All-time total
// ---------------------------------------------------------------------------

export interface WakaAllTimeRecord {
  readonly totalSeconds: number;
  readonly dailyAverageSeconds: number | null;
  readonly humanReadable: string | null;
  /**
   * False while WakaTime is still recomputing. Documented behaviour: on the
   * free plan, ranges of a year or more are refreshed on first request, so an
   * initial call can legitimately return a stale or partial figure.
   */
  readonly isUpToDate: boolean | null;
  readonly percentCalculated: number | null;
  /** First date the account has any data for, when reported. */
  readonly earliestDate: LocalDate | null;
  readonly latestDate: LocalDate | null;
}

export function normalizeAllTime(payload: WakaAllTimePayload): WakaAllTimeRecord {
  const data = payload.data;
  const range = data.range ?? null;
  return {
    totalSeconds: Math.round(data.total_seconds),
    dailyAverageSeconds:
      data.daily_average == null ? null : Math.round(data.daily_average),
    humanReadable: data.text ?? null,
    isUpToDate: data.is_up_to_date ?? null,
    percentCalculated: data.percent_calculated ?? null,
    earliestDate: asLocalDate(range?.start_date ?? firstTenChars(range?.start)),
    latestDate: asLocalDate(range?.end_date ?? firstTenChars(range?.end)),
  };
}

// ---------------------------------------------------------------------------
// Daily summaries
// ---------------------------------------------------------------------------

export interface WakaBreakdownRecord {
  readonly dimension: CollectedDimension;
  readonly name: string;
  readonly seconds: number;
  readonly percent: number | null;
}

export interface WakaDayRecord {
  /** The provider's own local date, stored verbatim - never shifted. */
  readonly date: LocalDate;
  readonly totalSeconds: number;
  readonly humanReadableTotal: string | null;
  /** The zone the provider aggregated this day in. */
  readonly providerTimezone: string | null;
  readonly rangeStart: Date | null;
  readonly rangeEnd: Date | null;
  readonly breakdowns: readonly WakaBreakdownRecord[];
}

/**
 * Maps one day's payload onto a record.
 *
 * Zero seconds produces a record with `totalSeconds: 0`, deliberately. A day
 * the owner did not code is a measured fact and must be stored, because the
 * alternative - no row - is indistinguishable from "never synced"
 * (requirement 4).
 */
export function normalizeDay(day: WakaSummaryDay): WakaDayRecord {
  const date = day.range.date;
  if (!isLocalDate(date)) {
    throw new Error(`WakaTime returned an unparseable summary date: ${date}`);
  }

  const breakdowns: WakaBreakdownRecord[] = [];
  const push = (dimension: CollectedDimension, entries: readonly WakaBreakdownEntry[] | null | undefined): void => {
    for (const entry of entries ?? []) {
      // A zero-second entry carries no information and only inflates row
      // counts; the day's own total already records "nothing happened".
      const seconds = Math.round(entry.total_seconds);
      if (seconds <= 0) continue;
      breakdowns.push({
        dimension,
        name: entry.name,
        seconds,
        percent: entry.percent ?? null,
      });
    }
  };

  push("LANGUAGE", day.languages);
  push("PROJECT", day.projects);
  push("EDITOR", day.editors);
  push("OPERATING_SYSTEM", day.operating_systems);
  push("CATEGORY", day.categories);

  return {
    date,
    // Taken from grand_total, NEVER by summing breakdowns: the breakdowns are
    // five views of these same seconds, so adding them would multiply.
    totalSeconds: Math.round(day.grand_total.total_seconds),
    humanReadableTotal: day.grand_total.text ?? null,
    providerTimezone: day.range.timezone ?? null,
    rangeStart: parseInstant(day.range.start),
    rangeEnd: parseInstant(day.range.end),
    breakdowns,
  };
}

/**
 * Whether a zero-second day from this payload can be trusted as a measurement.
 *
 * WakaTime answers HTTP 200 with zero-filled days for ANY range, including
 * dates before the account existed (F35). A zero is therefore only meaningful
 * inside a range the account could have produced data for - which is why the
 * backfill clamps to the account's own first day.
 *
 * When that floor is unknown, the clamp cannot be applied, and a zero day
 * becomes unattributable: it might mean "no coding" or "no account yet". The
 * honest move is then to drop it rather than store a fabricated measurement,
 * because a missing row reads as "unknown" while a stored 0 reads as "measured
 * no activity" (requirement 4).
 */
export function normalizeSummaries(
  payload: WakaSummariesPayload,
  options: { trustZeroDays?: boolean } = {},
): WakaDayRecord[] {
  const records = payload.data.map(normalizeDay);
  if (options.trustZeroDays === false) {
    return records.filter((record) => record.totalSeconds > 0);
  }
  return records;
}

/**
 * A day becomes an activity event only when it has time on it.
 *
 * A zero day is still STORED as a summary (that is the point of requirement 4),
 * but projecting it into the activity feed would put an "activity" entry on a
 * day with no activity.
 */
export function dayToEvent(record: WakaDayRecord): NormalizedEvent | null {
  if (record.totalSeconds <= 0) return null;
  return {
    domain: WAKATIME_DOMAIN,
    // A coding DAY, not a moment. `occurredAt` below is the day's start
    // boundary used as a sort key; WakaTime reports no instant for the
    // activity itself, and inventing one would be a fabricated measurement
    // (requirement 2).
    timestampPrecision: "DATE_ONLY",
    provenance: "PROVIDER_DAILY_SUMMARY",
    sourceTable: "coding_day_summaries",
    type: "coding_time",
    externalRef: record.date,
    // Midday in the provider's own day. A coding day is an interval, not an
    // instant, and the stored summary keeps the real bounds; this timestamp
    // exists only so the event sorts into the right day.
    occurredAt: record.rangeStart ?? new Date(`${record.date}T12:00:00.000Z`),
    localDate: record.date,
    // The provider's own phrasing when it gave one, so the feed reads the way
    // WakaTime's own UI does.
    title: record.humanReadableTotal ?? humanizeSeconds(record.totalSeconds).text,
    url: null,
    quantity: record.totalSeconds,
    unit: "seconds",
    // Durations themselves are not sensitive; the project NAMES are, and those
    // live in breakdown rows gated by scope rather than in this event.
    isPrivate: false,
    providerMetadata: {
      providerTimezone: record.providerTimezone,
      dimensionsAreAdditive: false,
    },
  };
}

export function normalizeSummariesBatch(
  payload: WakaSummariesPayload,
  options: { trustZeroDays?: boolean } = {},
): NormalizedBatch {
  const records = normalizeSummaries(payload, options);
  const dates = records.map((record) => record.date).sort();
  return {
    capability: "daily_summaries",
    events: records
      .map(dayToEvent)
      .filter((event): event is NormalizedEvent => event !== null),
    records,
    observedRange:
      dates.length === 0
        ? null
        : { from: dates[0] as LocalDate, to: dates[dates.length - 1] as LocalDate },
  };
}

// ---------------------------------------------------------------------------
// Presentation helpers (the ONLY place seconds become hours/minutes)
// ---------------------------------------------------------------------------

export interface HumanDuration {
  readonly seconds: number;
  readonly hours: number;
  readonly minutes: number;
  readonly text: string;
}

/** Formats seconds for display. Storage never uses this (requirement 3). */
export function humanizeSeconds(seconds: number): HumanDuration {
  const safe = Math.max(0, Math.round(seconds));
  const hours = Math.floor(safe / 3600);
  const minutes = Math.floor((safe % 3600) / 60);
  return {
    seconds: safe,
    hours,
    minutes,
    text: hours === 0 ? `${minutes}m` : `${hours}h ${minutes}m`,
  };
}

function parseInstant(value: string | null | undefined): Date | null {
  if (value == null || value === "") return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function firstTenChars(value: string | null | undefined): string | undefined {
  return value == null ? undefined : value.slice(0, 10);
}

function asLocalDate(value: string | null | undefined): LocalDate | null {
  if (value == null) return null;
  return isLocalDate(value) ? value : null;
}
