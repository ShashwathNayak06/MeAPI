/**
 * The unified activity timeline.
 *
 * ---------------------------------------------------------------------------
 * ONE EVENT PER UNDERLYING ACT (requirement 2)
 * ---------------------------------------------------------------------------
 * `activity_events` is unique on `(provider, type, external_ref)`, so a
 * re-sync cannot duplicate a row. The subtler risk is two CAPABILITIES
 * describing the same act, and there are two real cases:
 *
 *   GitHub commits vs the contribution calendar. The calendar is a per-day
 *   aggregate and is deliberately NOT projected into activity_events - it
 *   lives in `github_contribution_days` and is read only by the heatmap. If it
 *   were projected, every commit day would appear twice: once itemised, once
 *   as a daily total.
 *
 *   Contest participation vs rating change (D42). A rating change is not a
 *   separate act; it is the RESULT of entering the contest, delivered at the
 *   same moment by Codeforces (`ratingUpdateTimeSeconds` is the contest event's
 *   own timestamp). Emitting both would double every contest in the timeline
 *   and in any "contests entered" count. So one event carries the contest and
 *   its `oldRating`/`newRating`/`ratingChange`, and the rating PROGRESSION is a
 *   separate view over the same rows rather than separate rows.
 *
 * ---------------------------------------------------------------------------
 * DETERMINISTIC ORDER AND KEYSET PAGINATION
 * ---------------------------------------------------------------------------
 * Order is `occurred_at DESC, id DESC`. The id tiebreak is not decoration: 51
 * GitHub commits share a handful of timestamps, and without it two pages of
 * the same query can return the same row twice or skip one. The cursor encodes
 * both halves and the seek is `(occurred_at, id) < (cursor)`, which the
 * `(occurred_at DESC, id DESC)` index serves directly - no OFFSET, so page 50
 * costs what page 1 costs.
 */
import type { PrismaClient } from "../db/client.ts";
import type { Prisma } from "../generated/prisma/client.ts";
import type { Provider } from "../generated/prisma/enums.ts";
import { dbDateToLocalDate, localDateToDbDate, type LocalDate } from "../lib/time.ts";
import { activityVisibilityWhere, type Visibility } from "./visibility.ts";

export interface TimelineQuery {
  readonly providers?: readonly Provider[];
  readonly types?: readonly string[];
  readonly from?: LocalDate;
  readonly to?: LocalDate;
  readonly limit: number;
  readonly cursor?: string;
}

export interface TimelineEntry {
  readonly id: string;
  readonly provider: string;
  readonly domain: string;
  readonly type: string;
  /**
   * The canonical UTC instant, or NULL when the provider reported only a date.
   *
   * Null rather than a plausible-looking midnight: a daily coding summary
   * covers 00:00-23:59 and has no moment, and requirement 2 forbids inventing
   * one. `localDate` is authoritative for those records.
   */
  readonly occurredAt: string | null;
  readonly localDate: string;
  readonly timestampPrecision: "EXACT" | "DATE_ONLY";
  readonly title: string;
  readonly description: string | null;
  readonly url: string | null;
  readonly quantity: number;
  readonly unit: string;
  readonly visibility: "PUBLIC" | "PRIVATE";
  readonly provenance: string;
  readonly source: { readonly table: string; readonly naturalKey: string };
  readonly metadata: Record<string, unknown>;
}

export interface TimelinePage {
  // Mutable on purpose: these cross into a Zod-inferred response type,
  // and a readonly array is not assignable to that mutable one (same
  // reason as ResponseMeta.definitions in http/meta.ts).
  readonly entries: TimelineEntry[];
  readonly nextCursor: string | null;
  readonly hasMore: boolean;
}

/** Opaque keyset cursor: the ordering tuple, base64url-encoded. */
function encodeCursor(occurredAt: Date, id: string): string {
  return Buffer.from(`${occurredAt.toISOString()}|${id}`, "utf8").toString("base64url");
}

function decodeCursor(cursor: string): { occurredAt: Date; id: string } | null {
  try {
    const raw = Buffer.from(cursor, "base64url").toString("utf8");
    const separator = raw.lastIndexOf("|");
    if (separator === -1) return null;
    const occurredAt = new Date(raw.slice(0, separator));
    const id = raw.slice(separator + 1);
    if (Number.isNaN(occurredAt.getTime()) || id === "") return null;
    return { occurredAt, id };
  } catch {
    return null;
  }
}

export class InvalidCursorError extends Error {
  constructor() {
    super("The `cursor` is not a cursor this endpoint issued. Omit it to start from the newest entry.");
    this.name = "InvalidCursorError";
  }
}

export async function queryTimeline(
  prisma: PrismaClient,
  visibility: Visibility,
  query: TimelineQuery,
): Promise<TimelinePage> {
  // Authorization first: the requested providers are INTERSECTED with what the
  // key may read, never unioned. A `providers=GITHUB` filter on a
  // codeforces-only key yields nothing rather than an error, because the key
  // is not entitled to learn whether GitHub data exists.
  const allowed = new Set(visibility.providers);
  const requested = query.providers === undefined
    ? [...allowed]
    : query.providers.filter((provider) => allowed.has(provider));

  if (requested.length === 0) {
    return { entries: [], nextCursor: null, hasMore: false };
  }

  const seek = query.cursor === undefined ? null : decodeCursor(query.cursor);
  if (query.cursor !== undefined && seek === null) throw new InvalidCursorError();

  const where: Prisma.ActivityEventWhereInput = {
    ...activityVisibilityWhere(visibility),
    provider: { in: requested },
    ...(query.types !== undefined && query.types.length > 0
      ? { type: { in: [...query.types] } }
      : {}),
    ...(query.from !== undefined || query.to !== undefined
      ? {
          localDate: {
            ...(query.from !== undefined ? { gte: localDateToDbDate(query.from) } : {}),
            ...(query.to !== undefined ? { lte: localDateToDbDate(query.to) } : {}),
          },
        }
      : {}),
    // Keyset seek on the full ordering tuple, so ties never duplicate or skip.
    ...(seek !== null
      ? {
          OR: [
            { occurredAt: { lt: seek.occurredAt } },
            { occurredAt: seek.occurredAt, id: { lt: seek.id } },
          ],
        }
      : {}),
  };

  const rows = await prisma.activityEvent.findMany({
    where,
    orderBy: [{ occurredAt: "desc" }, { id: "desc" }],
    take: query.limit + 1,
  });

  const page = rows.slice(0, query.limit);
  const last = page[page.length - 1];

  return {
    entries: page.map(toEntry),
    nextCursor:
      rows.length > query.limit && last !== undefined
        ? encodeCursor(last.occurredAt, last.id)
        : null,
    hasMore: rows.length > query.limit,
  };
}

function toEntry(row: {
  id: string;
  provider: Provider;
  domain: string;
  type: string;
  occurredAt: Date;
  localDate: Date;
  timestampPrecision: string;
  title: string;
  description: string | null;
  url: string | null;
  quantity: Prisma.Decimal;
  unit: string;
  isPrivate: boolean;
  provenance: string;
  sourceTable: string;
  sourceId: string;
  providerMetadata: Prisma.JsonValue;
}): TimelineEntry {
  const dateOnly = row.timestampPrecision === "DATE_ONLY";
  return {
    id: row.id,
    provider: row.provider,
    domain: row.domain,
    type: row.type,
    // Suppressed for date-only records rather than exposed as a real instant.
    occurredAt: dateOnly ? null : row.occurredAt.toISOString(),
    localDate: dbDateToLocalDate(row.localDate),
    timestampPrecision: dateOnly ? "DATE_ONLY" : "EXACT",
    title: row.title,
    description: row.description,
    url: row.url,
    quantity: Number(row.quantity),
    unit: row.unit,
    visibility: row.isPrivate ? "PRIVATE" : "PUBLIC",
    provenance: row.provenance,
    source: { table: row.sourceTable, naturalKey: row.sourceId },
    metadata: (row.providerMetadata ?? {}) as Record<string, unknown>,
  };
}

/**
 * Per-provider, per-type counts for a date range.
 *
 * Database-side GROUP BY rather than counting in JavaScript: the period
 * endpoints only need the shape of the period, and pulling every row to count
 * it is the N+1 of aggregation.
 */
export async function queryActivityCounts(
  prisma: PrismaClient,
  visibility: Visibility,
  range: { from: LocalDate; to: LocalDate },
): Promise<Array<{ provider: string; type: string; count: number; quantity: number }>> {
  if (visibility.providers.length === 0) return [];

  const grouped = await prisma.activityEvent.groupBy({
    by: ["provider", "type"],
    where: {
      ...activityVisibilityWhere(visibility),
      localDate: {
        gte: localDateToDbDate(range.from),
        lte: localDateToDbDate(range.to),
      },
    },
    _count: { _all: true },
    _sum: { quantity: true },
  });

  return grouped
    .map((row) => ({
      provider: row.provider as string,
      type: row.type,
      count: row._count._all,
      quantity: Number(row._sum.quantity ?? 0),
    }))
    .sort((a, b) => b.count - a.count || a.provider.localeCompare(b.provider));
}

/** Distinct event types present, for documenting the filter vocabulary. */
export async function queryActivityTypes(
  prisma: PrismaClient,
  visibility: Visibility,
): Promise<string[]> {
  if (visibility.providers.length === 0) return [];
  const rows = await prisma.activityEvent.findMany({
    where: activityVisibilityWhere(visibility),
    select: { type: true },
    distinct: ["type"],
    orderBy: { type: "asc" },
  });
  return rows.map((row) => row.type);
}
