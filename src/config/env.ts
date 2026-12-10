/**
 * Environment validation.
 *
 * Deliberately a function over an injectable source rather than a module-level
 * `parse(process.env)`: that makes "what happens when a variable is missing"
 * testable without mutating global state, and keeps importing this module free
 * of side effects.
 *
 * Error messages list missing/invalid KEYS ONLY - never values - so a
 * misconfigured secret cannot be leaked into logs or a crash report.
 */
import { z } from "zod";

/** Rejects anything the host platform does not recognise as an IANA zone. */
function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

const booleanish = z
  .enum(["true", "false", "1", "0"])
  .transform((v) => v === "true" || v === "1");

export const EnvSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  LOG_LEVEL: z
    .enum(["trace", "debug", "info", "warn", "error", "fatal"])
    .default("info"),

  /**
   * Timezone for every local_date projection, streak and user-facing day
   * boundary. Canonical timestamps remain UTC regardless (requirement 1).
   */
  APP_TIMEZONE: z
    .string()
    .min(1)
    .default("Asia/Kolkata")
    .refine(isValidTimeZone, {
      message: "must be a valid IANA timezone identifier, e.g. Asia/Kolkata",
    }),

  // The only hard requirement - there is no sensible default for it.
  DATABASE_URL: z
    .string()
    .min(1)
    .refine((v) => v.startsWith("postgres://") || v.startsWith("postgresql://"), {
      message: "must be a postgresql:// connection string",
    }),

  RATE_LIMIT_MAX: z.coerce.number().int().positive().default(120),
  RATE_LIMIT_WINDOW_SECONDS: z.coerce.number().int().positive().default(60),

  PUBLIC_CORS_ORIGINS: z.string().default(""),

  // Provider credentials are optional: the app must boot and serve already
  // synced data with no provider configured at all.
  GITHUB_USERNAME: z.string().optional(),
  GITHUB_TOKEN: z.string().optional(),
  LEETCODE_USERNAME: z.string().optional(),
  LEETCODE_SESSION: z.string().optional(),
  LEETCODE_CSRF_TOKEN: z.string().optional(),
  CODEFORCES_HANDLE: z.string().optional(),
  /**
   * Personal OAuth token (`waka_tok_...`), sent as `Authorization: Bearer`.
   *
   * This - not WAKATIME_API_KEY - is what the REST API accepts. Since
   * 2026-11-01 WakaTime restricts API keys to editor plugins and answers every
   * read endpoint with HTTP 403 and "API Keys are only for plugins, use your
   * personal oauth token". Verified live on 2026-12-10 across four auth
   * encodings and five endpoints (F30).
   */
  WAKATIME_OAUTH_TOKEN: z.string().optional(),
  /**
   * The plugin API key. Accepted here ONLY so the wrong-credential-type case
   * can be detected and reported as an actionable message rather than a bare
   * 403, and so a value pasted here is matched by the log redaction patterns.
   * It is never sent to the REST API.
   */
  WAKATIME_API_KEY: z.string().optional(),
  /**
   * How many recent days an incremental sync re-fetches.
   *
   * WakaTime summaries are REVISABLE: today's total grows all day, and earlier
   * days receive late heartbeats when a machine reconnects. Only re-reading
   * "since the last sync" would freeze those stale, so a window of recent days
   * is always re-read and overwritten.
   */
  WAKATIME_OVERLAP_DAYS: z.coerce.number().int().min(1).max(90).default(7),
  /**
   * Days per summaries request. WakaTime documents no maximum span, so this is
   * conservative and configurable rather than assumed.
   */
  WAKATIME_SUMMARY_CHUNK_DAYS: z.coerce.number().int().min(1).max(180).default(7),

  SYNC_SCHEDULER_ENABLED: booleanish.default(false),
  /**
   * Minutes between scheduler ticks.
   *
   * This bounds how precisely a provider interval can be honoured: with a
   * 5-minute tick, a 30-minute interval fires between 30 and 35 minutes after
   * the last success. It is not itself a sync interval.
   */
  SYNC_SCHEDULER_TICK_MINUTES: z.coerce.number().int().min(1).max(1440).default(5),

  /**
   * Per-provider sync intervals, in minutes.
   *
   * Each is independent because the providers have genuinely different
   * cadences and genuinely different costs:
   *
   *   GitHub 60      - ~60-80 requests per sync against a 5000/hour budget.
   *   Codeforces 120 - documented 1 request / 2 seconds; a sync is a handful
   *                    of calls, and the multi-megabyte problemset is cached
   *                    for 7 days so routine syncs never download it.
   *   LeetCode 30    - the important one. `recentAcSubmissionList` exposes at
   *                    most 20 ACCEPTED submissions with no cursor, so the
   *                    interval is not a freshness preference, it is a DATA
   *                    LOSS boundary: solve more than 20 problems between two
   *                    syncs and the overflow is unrecoverable for ever. At
   *                    720 minutes that needed under two solves an hour. 30
   *                    minutes costs ~5 requests spaced 1.2s apart, 48 times
   *                    a day, which is modest for an undocumented endpoint.
   *   WakaTime 60    - ~3-5 requests per sync against documented guidance of
   *                    "fewer than 10 requests per second over any 5 minute
   *                    period". Hourly is far inside that, and the 7-day
   *                    overlap re-read means an hourly miss loses nothing.
   */
  GITHUB_SYNC_INTERVAL_MINUTES: z.coerce.number().int().min(5).max(43_200).default(60),
  CODEFORCES_SYNC_INTERVAL_MINUTES: z.coerce.number().int().min(5).max(43_200).default(120),
  LEETCODE_SYNC_INTERVAL_MINUTES: z.coerce.number().int().min(5).max(43_200).default(30),
  WAKATIME_SYNC_INTERVAL_MINUTES: z.coerce.number().int().min(5).max(43_200).default(60),
  SYNC_BACKFILL_START_DATE: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "must be YYYY-MM-DD")
    .optional(),
  SYNC_BACKOFF_BASE_SECONDS: z.coerce.number().int().positive().default(60),
  SYNC_BACKOFF_MAX_SECONDS: z.coerce.number().int().positive().default(21_600),
  SYNC_MAX_ATTEMPTS: z.coerce.number().int().positive().default(5),
});

export type Env = z.infer<typeof EnvSchema>;

export class EnvValidationError extends Error {
  readonly issues: ReadonlyArray<{ key: string; message: string }>;

  constructor(issues: ReadonlyArray<{ key: string; message: string }>) {
    const summary = issues.map((i) => `  - ${i.key}: ${i.message}`).join("\n");
    super(
      `Invalid environment configuration (${issues.length} problem${
        issues.length === 1 ? "" : "s"
      }):\n${summary}\n\nCopy .env.example to .env and fill in the missing values.`,
    );
    this.name = "EnvValidationError";
    this.issues = issues;
  }
}

/**
 * Values that are present in .env but obviously not real. Copying
 * .env.example to .env leaves placeholders behind, and treating those as
 * configured is actively harmful: the scheduler would mark providers enabled
 * and then hammer GitHub with `ghp_replace_me` until it backed off. Absent is
 * the honest reading.
 */
const PLACEHOLDER_PATTERNS: readonly RegExp[] = [
  /^your[-_]/i,
  /replace[-_]?me/i,
  /^change[-_]?me/i,
  /^(xxx+|todo|tbd|placeholder|example)$/i,
];

export function isPlaceholderValue(value: string): boolean {
  return PLACEHOLDER_PATTERNS.some((pattern) => pattern.test(value.trim()));
}

/**
 * Treats empty strings and template placeholders as absent. Without this, a
 * line like `GITHUB_TOKEN=` would satisfy an `optional()` check and fail
 * confusingly much later when a provider authenticates with "".
 *
 * DATABASE_URL is exempt: it is required, so a placeholder there must surface
 * as a validation error naming the key, not vanish into "missing".
 */
function withoutBlanksOrPlaceholders(
  source: Record<string, string | undefined>,
): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined || value.trim() === "") continue;
    if (key !== "DATABASE_URL" && isPlaceholderValue(value)) continue;
    out[key] = value;
  }
  return out;
}

export function parseEnv(source: Record<string, string | undefined>): Env {
  const result = EnvSchema.safeParse(withoutBlanksOrPlaceholders(source));
  if (result.success) return result.data;

  const issues = result.error.issues.map((issue) => ({
    key: issue.path.join(".") || "(root)",
    // `received`/`input` are intentionally not interpolated: for a bad
    // DATABASE_URL that would print credentials.
    message: issue.message,
  }));
  throw new EnvValidationError(issues);
}

let cached: Env | null = null;

/** Parses and caches `process.env`. Throws EnvValidationError on first use. */
export function getEnv(): Env {
  cached ??= parseEnv(process.env);
  return cached;
}

/** Test-only hook so suites can reset or inject configuration. */
export function setEnvForTesting(env: Env | null): void {
  cached = env;
}
