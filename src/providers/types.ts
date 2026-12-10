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
  /**
   * Batch-scoped context the adapter's own normalize() needs but which is not
   * part of the payload - e.g. which repository a page of commits came from.
   * Opaque to the engine.
   */
  readonly meta?: Record<string, unknown>;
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

/**
 * What a persist() call actually did. The distinctions are load-bearing:
 *
 *   created - a row that did not exist before.
 *   updated - an existing row whose values were refreshed. An upsert is NOT
 *             automatically a create; counting it as one overstates growth and
 *             makes an idempotent re-sync look like it imported everything
 *             again.
 *   skipped - a deliberate no-op: already present and unchanged, or a row we
 *             chose not to store.
 *   failed  - the provider returned it but it could not be persisted. Distinct
 *             from skipped, because this one needs investigating.
 */
export interface PersistStats {
  readonly created: number;
  readonly updated: number;
  readonly skipped: number;
  readonly failed: number;
}

/**
 * One syncable capability of one provider.
 *
 * Phase 2 put fetch/normalize/persist/nextCursor directly on DataProvider with
 * a single cursor. That cannot express per-capability cursors (Phase 3
 * requirement): a provider's capabilities advance at different rates - commits
 * move on every push, the contribution calendar once a day - so each needs its
 * own watermark and its own coverage row. Hence this split (decision D20).
 *
 * The engine drives each capability independently, so one failing capability
 * does not abort its siblings.
 */
export interface CapabilitySync<TRaw = unknown> {
  readonly capability: Capability;

  /**
   * Human-readable note on why history cannot reach further back, stored on
   * the coverage row. Null when the capability has no inherent limit.
   */
  readonly historyLimitReason?: string | null;

  /**
   * Whether completing a run means the requested window is actually covered.
   *
   * Default true: most capabilities ask the provider for a range and get
   * everything in it, so a successful run genuinely covers that range.
   *
   * Set FALSE for a capability that can only ever see a slice of what it asks
   * for - LeetCode's `recentAcSubmissionList` returns at most 20 accepted
   * submissions regardless of the range requested. Claiming the window would
   * assert history we demonstrably do not have, so coverage then widens only
   * over dates actually observed in the data.
   */
  readonly coversRequestedWindow?: boolean;

  /**
   * Whether this capability establishes WHOSE data the provider is returning.
   *
   * Default false. Set TRUE on the capability that resolves the configured
   * handle to an account - LeetCode's `profile`, for instance. When such a
   * capability fails, the run is FAILED rather than PARTIAL_SUCCESS, for the
   * same reason a credential failure is (D22): if the account cannot be
   * resolved, other capabilities that "succeeded" either returned nothing or
   * returned data we cannot attribute to the owner, and PARTIAL_SUCCESS reads
   * to an operator as "mostly fine".
   */
  readonly identityCritical?: boolean;

  /** The ONLY impure step: paginates and throttles. Mocked in tests. */
  fetch(ctx: SyncContext): AsyncIterable<RawBatch<TRaw>>;

  /** PURE. Recorded payload in, domain records out. Unit-tested from fixtures. */
  normalize(batch: RawBatch<TRaw>, ctx: SyncContext): NormalizedBatch;

  /**
   * Idempotent upserts on natural keys. Receives a Prisma transaction client.
   * Must be safe to run twice with identical input.
   */
  persist(batch: NormalizedBatch, tx: PersistenceClient): Promise<PersistStats>;

  /**
   * Watermark for the next incremental run, or null to leave it unchanged.
   * Called only AFTER persist() has committed - a cursor that advances past
   * data that was never written is how a sync silently loses history.
   */
  nextCursor(batch: NormalizedBatch, previous: string | null): string | null;
}

/**
 * The persistence surface handed to persist(). Deliberately `unknown`-shaped
 * at this layer: the core contract must not depend on the Prisma client type,
 * or every future provider inherits that coupling. Adapters cast to the
 * concrete client they need.
 */
export type PersistenceClient = unknown;

export interface DataProvider {
  readonly key: ProviderKey;
  readonly displayName: string;

  /** Checked at boot. Must never throw and never echo a credential. */
  checkConfig(env: Record<string, string | undefined>): ConfigStatus;

  /** Declared in intended execution order; dependencies first. */
  readonly syncs: readonly AnyCapabilitySync[];
}

/**
 * Type-erased capability for the registry and the engine, which never need the
 * raw payload type. `unknown` is the correct erasure: RawBatch is covariant in
 * its payload for `fetch`'s return position, and `normalize`'s parameter is
 * declared with method syntax, which TypeScript checks bivariantly - so a
 * concrete CapabilitySync<GithubRepository> is assignable here.
 */
export type AnyCapabilitySync = CapabilitySync<unknown>;

/** Capability names a provider declares, derived from its syncs. */
export function providerCapabilities(provider: DataProvider): readonly Capability[] {
  return provider.syncs.map((sync) => sync.capability);
}
