/**
 * Zod contract schemas for WakaTime payloads.
 *
 * Shapes follow the official documentation at https://wakatime.com/developers
 * (read 2026-12-10). The documentation is known to be partly stale - it still
 * describes Basic-auth API keys for endpoints that now refuse them (F30) - so
 * these schemas are deliberately permissive about fields we do not use and
 * strict about the ones we store: a missing `total_seconds` must fail loudly
 * rather than default to 0, because 0 seconds is a real, meaningful value here
 * and must never be fabricated (requirement 4).
 *
 * Every optional field below is optional because the live API omits it for some
 * accounts, not as a convenience.
 */
import { z } from "zod";

/**
 * One breakdown entry: a language, project, editor, OS or category.
 *
 * `total_seconds` is the canonical figure; `digital`, `text`, `hours` and
 * `minutes` are the provider's own presentation strings, kept only where they
 * are cheap and useful for display parity.
 */
export const WakaBreakdownEntrySchema = z.object({
  name: z.string(),
  total_seconds: z.number(),
  percent: z.number().nullable().optional(),
  digital: z.string().nullable().optional(),
  text: z.string().nullable().optional(),
  hours: z.number().int().nullable().optional(),
  minutes: z.number().int().nullable().optional(),
  seconds: z.number().int().nullable().optional(),
});

export type WakaBreakdownEntry = z.infer<typeof WakaBreakdownEntrySchema>;

export const WakaGrandTotalSchema = z.object({
  // Required: this is THE number. An absent total is drift, not zero.
  total_seconds: z.number(),
  digital: z.string().nullable().optional(),
  text: z.string().nullable().optional(),
  hours: z.number().int().nullable().optional(),
  minutes: z.number().int().nullable().optional(),
});

/**
 * The `range` block of one daily summary.
 *
 * `date` is the local calendar date the day was aggregated in, and `timezone`
 * names the zone that aggregation used. Together they are the only honest
 * record of which day this is: the totals are already summed, so the date
 * cannot be re-bucketed into a different zone afterwards (requirement 7).
 */
export const WakaRangeSchema = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "expected YYYY-MM-DD"),
  start: z.string().nullable().optional(),
  end: z.string().nullable().optional(),
  timezone: z.string().nullable().optional(),
  text: z.string().nullable().optional(),
});

export const WakaSummaryDaySchema = z.object({
  grand_total: WakaGrandTotalSchema,
  range: WakaRangeSchema,
  languages: z.array(WakaBreakdownEntrySchema).nullable().optional(),
  projects: z.array(WakaBreakdownEntrySchema).nullable().optional(),
  editors: z.array(WakaBreakdownEntrySchema).nullable().optional(),
  operating_systems: z.array(WakaBreakdownEntrySchema).nullable().optional(),
  categories: z.array(WakaBreakdownEntrySchema).nullable().optional(),
  // `dependencies` and `machines` are deliberately NOT read. Dependencies are
  // file-level detail we have no use for, and machine names identify hardware;
  // both are collected by nobody here (requirement 8).
});

export type WakaSummaryDay = z.infer<typeof WakaSummaryDaySchema>;

export const WakaSummariesSchema = z.object({
  data: z.array(WakaSummaryDaySchema),
  start: z.string().nullable().optional(),
  end: z.string().nullable().optional(),
  // Present on free accounts when the request reached past the retained
  // window. Exact spelling varies, so both are accepted and either one means
  // "the provider truncated this".
  is_up_to_date: z.boolean().nullable().optional(),
  is_truncated: z.boolean().nullable().optional(),
});

export type WakaSummariesPayload = z.infer<typeof WakaSummariesSchema>;

export const WakaUserSchema = z.object({
  data: z.object({
    id: z.string().nullable().optional(),
    username: z.string().nullable().optional(),
    display_name: z.string().nullable().optional(),
    full_name: z.string().nullable().optional(),
    website: z.string().nullable().optional(),
    // The zone WakaTime aggregates this account's days in. The single most
    // important field on this endpoint for our purposes.
    timezone: z.string().nullable().optional(),
    created_at: z.string().nullable().optional(),
    last_heartbeat_at: z.string().nullable().optional(),
    last_plugin_name: z.string().nullable().optional(),
    // Plan identification varies by account age; all three are optional and
    // the adapter treats any of them as a hint, never as a guarantee.
    plan: z.string().nullable().optional(),
    has_premium_features: z.boolean().nullable().optional(),
    is_hireable: z.boolean().nullable().optional(),
    city: z
      .object({ name: z.string().nullable().optional() })
      .nullable()
      .optional(),
    // Email is NOT read. It is a personal identifier this project has no use
    // for, and not collecting it is cheaper than redacting it everywhere.
  }),
});

export type WakaUserPayload = z.infer<typeof WakaUserSchema>;

export const WakaAllTimeSchema = z.object({
  data: z.object({
    total_seconds: z.number(),
    text: z.string().nullable().optional(),
    decimal: z.string().nullable().optional(),
    digital: z.string().nullable().optional(),
    daily_average: z.number().nullable().optional(),
    /** False while WakaTime is still recomputing the figure. */
    is_up_to_date: z.boolean().nullable().optional(),
    percent_calculated: z.number().nullable().optional(),
    range: z
      .object({
        start_date: z.string().nullable().optional(),
        end_date: z.string().nullable().optional(),
        start: z.string().nullable().optional(),
        end: z.string().nullable().optional(),
        timezone: z.string().nullable().optional(),
      })
      .nullable()
      .optional(),
    timeout: z.number().nullable().optional(),
  }),
});

export type WakaAllTimePayload = z.infer<typeof WakaAllTimeSchema>;
