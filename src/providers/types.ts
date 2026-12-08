/**
 * The provider contract (requirement 6).
 *
 * Nothing in this file mentions commits, problems or repositories. The core
 * abstraction is domain-independent: a provider produces dated, quantified
 * events in some life domain. That is as true of a Spotify play or a gym
 * session as of a git commit.
 *
 * Domain-specific knowledge lives in each adapter folder and in that domain's
 * own tables. The deliberate shape is a domain-neutral CORE with a
 * domain-specific PERIPHERY, so adding Steam touches no existing adapter.
 *
 * No adapters are implemented yet - Phase 3 onwards. This is the seam they
 * will plug into, and it is here now so the abstraction can be reviewed before
 * four integrations are written against it.
 */
import type { LocalDate } from "../lib/time.ts";

export type ProviderKey = "GITHUB" | "LEETCODE" | "CODEFORCES" | "WAKATIME";

/**
 * An open vocabulary, not an enum: capabilities proliferate per domain
 * ("commits", "tracks_played", "workouts", "transactions"). Keeping it a string
 * means a new data source needs no schema migration (decision D16).
 */
export type Capability = string;

export type SyncMode = "FULL_BACKFILL" | "INCREMENTAL";

export interface ConfigStatus {
  readonly configured: boolean;
  /** Names of absent environment variables. Never their values. */
  readonly missing: readonly string[];
  readonly reason?: string;
}

export interface StepLogger {
  debug(step: string, message: string, meta?: Record<string, unknown>): void;
  info(step: string, message: string, meta?: Record<string, unknown>): void;
  warn(step: string, message: string, meta?: Record<string, unknown>): void;
  error(step: string, message: string, meta?: Record<string, unknown>): void;
}

export interface SyncContext {
  readonly mode: SyncMode;
  /** Opaque watermark this adapter itself wrote last run. */
  readonly cursor: string | null;
  readonly window: { readonly start: Date; readonly end: Date };
  readonly timeZone: string;
  readonly logger: StepLogger;
  readonly signal: AbortSignal;
}

export interface RawBatch<TRaw> {
  readonly capability: Capability;
  readonly items: readonly TRaw[];
  /** Provider pagination position, for checkpointing mid-backfill. */
  readonly pageCursor: string | null;
  readonly fetchedAt: Date;
  /** Set when the provider served this capability only partially. */
  readonly degraded?: { readonly reason: string };
}

/**
 * A domain-neutral event. `quantity` + `unit` is what makes one shape work
 * across domains: 1 "count" for a commit, 5400 "seconds" for a coding session,
 * 7.2 "km" for a run, 420 "INR" for a transaction.
 */
export interface NormalizedEvent {
  readonly domain: string;
  readonly type: string;
  readonly externalRef: string;
  readonly occurredAt: Date;
  readonly localDate: LocalDate;
  readonly title: string;
  readonly description?: string | null;
  readonly url?: string | null;
  readonly quantity: number;
  readonly unit: string;
  readonly isPrivate: boolean;
  /** Sanitised before persistence by sanitizeMetadata(). */
  readonly providerMetadata?: Record<string, unknown>;
}

export interface NormalizedBatch {
  readonly capability: Capability;
  readonly events: readonly NormalizedEvent[];
  /**
   * Domain-specific records for this provider's own tables, opaque to the
   * sync engine and interpreted only by the adapter's own persist().
   */
  readonly records?: readonly unknown[];
  /** Earliest and latest dates genuinely observed, for provider_coverage. */
  readonly observedRange: { readonly from: LocalDate; readonly to: LocalDate } | null;
}

export interface PersistStats {
  readonly created: number;
  readonly updated: number;
  readonly skipped: number;
}

export interface DataProvider<TRaw = unknown> {
  readonly key: ProviderKey;
  readonly displayName: string;
  readonly capabilities: readonly Capability[];

  /** Checked at boot. Must never throw and never echo a credential. */
  checkConfig(env: Record<string, string | undefined>): ConfigStatus;

  /** The ONLY impure step: paginates and throttles. Mocked in tests. */
  fetch(ctx: SyncContext): AsyncIterable<RawBatch<TRaw>>;

  /** PURE. Recorded payload in, domain records out. Unit-tested from fixtures. */
  normalize(batch: RawBatch<TRaw>, ctx: SyncContext): NormalizedBatch;

  /** Idempotent upserts on natural keys. */
  persist(batch: NormalizedBatch, tx: unknown): Promise<PersistStats>;

  /** Watermark for the next incremental run. */
  nextCursor(batch: NormalizedBatch, previous: string | null): string | null;
}
