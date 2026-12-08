/**
 * Time handling.
 *
 * The rule for the whole codebase (requirement 1):
 *   - Canonical instants are UTC. Every `timestamptz` column, every Date in
 *     memory, every API timestamp field is UTC.
 *   - "Days" are LOCAL. Streaks, heatmaps, daily aggregation and user-facing
 *     date boundaries use the profile timezone (Asia/Kolkata by default).
 *
 * Nothing here depends on the host machine's timezone, so results are identical
 * on a developer laptop in IST and a CI runner in UTC. That property is what
 * the boundary tests pin down.
 *
 * No date library: the Intl API already carries the IANA database, including
 * DST transitions, so adding one would be a dependency without a requirement.
 */

/** A local calendar date with no time or zone, as `YYYY-MM-DD`. */
export type LocalDate = string;

const LOCAL_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export function isLocalDate(value: string): value is LocalDate {
  if (!LOCAL_DATE_PATTERN.test(value)) return false;
  // Reject calendar-invalid dates like 2026-02-31 that match the pattern.
  const [y, m, d] = value.split("-").map(Number) as [number, number, number];
  const probe = new Date(Date.UTC(y, m - 1, d));
  return (
    probe.getUTCFullYear() === y &&
    probe.getUTCMonth() === m - 1 &&
    probe.getUTCDate() === d
  );
}

function partsIn(instant: Date, timeZone: string): Record<string, number> {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  const out: Record<string, number> = {};
  for (const part of formatter.formatToParts(instant)) {
    if (part.type !== "literal") out[part.type] = Number(part.value);
  }
  return out;
}

function required(parts: Record<string, number>, key: string): number {
  const value = parts[key];
  if (value === undefined) {
    throw new Error(`Intl did not return a "${key}" part; unsupported runtime`);
  }
  return value;
}

/**
 * Offset of `timeZone` from UTC at `instant`, in milliseconds.
 * Asia/Kolkata is a constant +19_800_000 (+05:30); zones with DST vary, which
 * is why this takes an instant rather than just a zone.
 */
export function zoneOffsetMs(instant: Date, timeZone: string): number {
  const parts = partsIn(instant, timeZone);
  const wallClockAsUtc = Date.UTC(
    required(parts, "year"),
    required(parts, "month") - 1,
    required(parts, "day"),
    required(parts, "hour"),
    required(parts, "minute"),
    required(parts, "second"),
  );
  // Intl only resolves to whole seconds, so compare against a truncated
  // instant or the offset picks up sub-second noise.
  const truncated = Math.floor(instant.getTime() / 1000) * 1000;
  return wallClockAsUtc - truncated;
}

/** The local calendar date on which `instant` falls, in `timeZone`. */
export function toLocalDate(instant: Date, timeZone: string): LocalDate {
  const parts = partsIn(instant, timeZone);
  const year = String(required(parts, "year")).padStart(4, "0");
  const month = String(required(parts, "month")).padStart(2, "0");
  const day = String(required(parts, "day")).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

/**
 * The UTC instant at which a local day begins.
 *
 * Two passes: the offset itself depends on the instant we are solving for, so
 * the first pass gets close and the second corrects it. This matters only on
 * DST transition days - Asia/Kolkata converges on the first pass - but getting
 * it right generically is cheaper than special-casing later.
 */
export function startOfLocalDayUtc(localDate: LocalDate, timeZone: string): Date {
  if (!isLocalDate(localDate)) {
    throw new RangeError(`Invalid local date: ${localDate}`);
  }
  const [y, m, d] = localDate.split("-").map(Number) as [number, number, number];
  const wallClock = Date.UTC(y, m - 1, d, 0, 0, 0, 0);

  let instantMs = wallClock;
  for (let pass = 0; pass < 2; pass += 1) {
    instantMs = wallClock - zoneOffsetMs(new Date(instantMs), timeZone);
  }
  return new Date(instantMs);
}

/**
 * Half-open UTC range `[startUtc, endUtc)` covering a local day.
 * Half-open, not inclusive, so consecutive days neither overlap nor leave a
 * one-millisecond hole between them.
 */
export function localDayRangeUtc(
  localDate: LocalDate,
  timeZone: string,
): { startUtc: Date; endUtc: Date } {
  const startUtc = startOfLocalDayUtc(localDate, timeZone);
  const endUtc = startOfLocalDayUtc(addLocalDays(localDate, 1), timeZone);
  return { startUtc, endUtc };
}

/** Half-open UTC range covering an inclusive span of local dates. */
export function localRangeToUtc(
  fromLocalDate: LocalDate,
  toLocalDate_: LocalDate,
  timeZone: string,
): { startUtc: Date; endUtc: Date } {
  return {
    startUtc: startOfLocalDayUtc(fromLocalDate, timeZone),
    endUtc: startOfLocalDayUtc(addLocalDays(toLocalDate_, 1), timeZone),
  };
}

/** Calendar arithmetic on a local date. DST-safe because no time is involved. */
export function addLocalDays(localDate: LocalDate, days: number): LocalDate {
  if (!isLocalDate(localDate)) {
    throw new RangeError(`Invalid local date: ${localDate}`);
  }
  const [y, m, d] = localDate.split("-").map(Number) as [number, number, number];
  const shifted = new Date(Date.UTC(y, m - 1, d + days));
  return toUtcDateString(shifted);
}

/** Whole days between two local dates (`to - from`). */
export function diffLocalDays(from: LocalDate, to: LocalDate): number {
  const a = Date.parse(`${from}T00:00:00.000Z`);
  const b = Date.parse(`${to}T00:00:00.000Z`);
  return Math.round((b - a) / 86_400_000);
}

/** Inclusive list of local dates. Guarded so a reversed range yields nothing. */
export function eachLocalDate(from: LocalDate, to: LocalDate): LocalDate[] {
  const out: LocalDate[] = [];
  const span = diffLocalDays(from, to);
  for (let i = 0; i <= span; i += 1) out.push(addLocalDays(from, i));
  return out;
}

/** Today's local date in `timeZone`. */
export function todayLocalDate(timeZone: string, now: Date = new Date()): LocalDate {
  return toLocalDate(now, timeZone);
}

/**
 * Encodes a local date for a Postgres `date` column.
 *
 * Prisma maps `@db.Date` through a JS Date, so the convention across this
 * codebase is UTC midnight of the local date. Writing a non-midnight instant
 * here is how a date column silently shifts by a day.
 */
export function localDateToDbDate(localDate: LocalDate): Date {
  if (!isLocalDate(localDate)) {
    throw new RangeError(`Invalid local date: ${localDate}`);
  }
  return new Date(`${localDate}T00:00:00.000Z`);
}

/** Reads a Postgres `date` value back into a local date string. */
export function dbDateToLocalDate(value: Date): LocalDate {
  return toUtcDateString(value);
}

function toUtcDateString(date: Date): LocalDate {
  const year = String(date.getUTCFullYear()).padStart(4, "0");
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  const day = String(date.getUTCDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}
