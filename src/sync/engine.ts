/**
 * The synchronisation engine.
 *
 * Provider-agnostic: it knows about locks, jobs, cursors, coverage and
 * failure handling, and nothing about commits or repositories. Adding a
 * provider adds no code here.
 *
 * The correctness property everything else serves: **rows, the unified
 * activity projection, and the cursor are written in ONE transaction per
 * batch.** So either a batch landed and the cursor moved, or neither happened.
 * There is no ordering in which a crash loses data, and re-running re-reads
 * from the last committed batch - idempotent work, never skipped history.
 *
 * Failure isolation is per capability: a provider whose commits fail still
 * records its repositories, and the job ends PARTIAL_SUCCESS naming exactly
 * what degraded.
 */
import type { PrismaClient } from "../db/client.ts";
import type { Prisma } from "../generated/prisma/client.ts";
import type {
  ActivityDomain,
  CoverageKind as DbCoverageKind,
  EventProvenance,
  Provider,
  SyncMode as DbSyncMode,
  SyncStatus,
  SyncTrigger,
  TimestampPrecision,
} from "../generated/prisma/enums.ts";
import type { Logger } from "../lib/logger.ts";
import { sanitizeMetadata } from "../lib/metadata.ts";
import { localDateToDbDate, toLocalDate, type LocalDate } from "../lib/time.ts";
import { getProvider } from "../providers/registry.ts";
import type {
  AnyCapabilitySync,
  NormalizedEvent,
  ProviderKey,
  SyncContext,
} from "../providers/types.ts";
import {
  isRetryable,
  nextAttemptDelayMs,
  ProviderError,
  providerBackoffUntil,
  type BackoffOptions,
} from "./backoff.ts";
import { readCapabilityState, recordCoverageGap, resolveGapsWithin, upsertCoverage } from "./coverage.ts";
import { withProviderLock } from "./lock.ts";
import { SyncLogger } from "./sync-logger.ts";

export type SkipReason =
  | "LOCK_HELD"
  | "DISABLED"
  | "NOT_CONFIGURED"
  | "NO_ADAPTER"
  | "IN_BACKOFF";

export interface CapabilityOutcome {
  readonly capability: string;
  readonly ok: boolean;
  readonly batches: number;
  readonly created: number;
  readonly updated: number;
  readonly skipped: number;
  readonly failed: number;
  readonly fetched: number;
  readonly errorKind?: string;
  readonly errorMessage?: string;
}

export interface SyncRunResult {
  readonly provider: ProviderKey;
  readonly syncJobId: string | null;
  readonly status: SyncStatus | "SKIPPED";
  readonly skipReason?: SkipReason;
  readonly capabilities: readonly CapabilityOutcome[];
  readonly durationMs: number;
}

export interface EngineOptions {
  readonly prisma: PrismaClient;
  readonly logger: Logger;
  readonly timeZone: string;
  readonly backoff: BackoffOptions;
  readonly maxAttempts: number;
  /** Earliest date a full backfill reaches for. */
  readonly backfillStartDate?: LocalDate | undefined;
  readonly env: Record<string, string | undefined>;
  readonly now?: () => Date;
  /** Injected for tests so retry delays do not actually sleep. */
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export interface RunRequest {
  readonly provider: ProviderKey;
  readonly mode: "FULL_BACKFILL" | "INCREMENTAL";
  readonly trigger: SyncTrigger;
  /** Restrict to a subset of capabilities. Empty/absent means all. */
  readonly capabilities?: readonly string[];
  readonly signal?: AbortSignal;
  /** Ignore `backoffUntil`. Manual runs are an explicit human override. */
  readonly force?: boolean;
  /**
   * Pre-minted job id. The runner generates it so POST /sync can return an id
   * immediately, before the run starts. When absent the engine mints its own.
   */
  readonly jobId?: string;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(new ProviderError("ABORTED", "Sync aborted"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new ProviderError("ABORTED", "Sync aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Flushes job progress to the database while a capability runs.
 *
 * Batched deliberately: writing after every batch would add a round trip to
 * the hot loop for information nobody reads that often. Writing only at the
 * end - the previous behaviour - left a 50-second backfill completely opaque
 * and a crashed job with zero counters. So: flush when enough batches have
 * accumulated OR enough time has passed, whichever comes first.
 */
class ProgressWriter {
  private readonly prisma: PrismaClient;
  private readonly jobId: string;
  private readonly logger: Logger;
  private readonly everyBatches: number;
  private readonly everyMs: number;

  private batchesSinceFlush = 0;
  private lastFlushAt = 0;

  readonly totals = { fetched: 0, created: 0, updated: 0, skipped: 0, failed: 0 };
  capability: string | null = null;
  completed = 0;

  constructor(
    prisma: PrismaClient,
    jobId: string,
    logger: Logger,
    everyBatches = 5,
    everyMs = 3_000,
  ) {
    this.prisma = prisma;
    this.jobId = jobId;
    this.logger = logger;
    this.everyBatches = everyBatches;
    this.everyMs = everyMs;
  }

  add(stats: { created: number; updated: number; skipped: number; failed: number }, fetched: number): void {
    this.totals.fetched += fetched;
    this.totals.created += stats.created;
    this.totals.updated += stats.updated;
    this.totals.skipped += stats.skipped;
    this.totals.failed += stats.failed;
    this.batchesSinceFlush += 1;
  }

  /** Writes if a threshold is met, or unconditionally when `force`. */
  async maybeFlush(force = false): Promise<void> {
    const now = Date.now();
    const due =
      force ||
      this.batchesSinceFlush >= this.everyBatches ||
      now - this.lastFlushAt >= this.everyMs;
    if (!due) return;

    this.batchesSinceFlush = 0;
    this.lastFlushAt = now;
    try {
      await this.prisma.syncJob.update({
        where: { id: this.jobId },
        data: {
          currentCapability: this.capability,
          capabilitiesCompleted: this.completed,
          recordsFetched: this.totals.fetched,
          recordsCreated: this.totals.created,
          recordsUpdated: this.totals.updated,
          recordsSkipped: this.totals.skipped,
          recordsFailed: this.totals.failed,
          heartbeatAt: new Date(),
        },
      });
    } catch (error) {
      // Progress is observability, not correctness: never fail a sync for it.
      this.logger.debug("could not flush sync progress", { error });
    }
  }
}

export class SyncEngine {
  private readonly options: EngineOptions;
  private readonly now: () => Date;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;

  constructor(options: EngineOptions) {
    this.options = options;
    this.now = options.now ?? ((): Date => new Date());
    this.sleep = options.sleep ?? defaultSleep;
  }

  /**
   * Runs one provider end to end. Never throws for provider-side failures -
   * those become a job row with a status, which is what callers report on.
   */
  async run(request: RunRequest): Promise<SyncRunResult> {
    const startedAt = this.now();
    const { prisma, logger } = this.options;
    const providerKey = request.provider;

    const adapter = getProvider(providerKey);
    if (adapter === null) {
      return this.skipped(providerKey, "NO_ADAPTER", startedAt, request.jobId, request.mode, request.trigger);
    }

    const integration = await prisma.integration.findUnique({
      where: { provider: providerKey as Provider },
    });

    const config = adapter.checkConfig(this.options.env);
    if (!config.configured) {
      logger.warn("sync skipped: provider not configured", {
        provider: providerKey,
        missing: config.missing,
      });
      return this.skipped(providerKey, "NOT_CONFIGURED", startedAt, request.jobId, request.mode, request.trigger);
    }
    // An EXPLICIT owner disable is honoured whatever the trigger: it records a
    // decision, and a manual run should not quietly override it. `--force` is
    // the documented way to say "yes, I mean it this time".
    if (integration?.disabledByOwnerAt != null && request.force !== true) {
      logger.warn("sync skipped: disabled by the owner", {
        provider: providerKey,
        disabledAt: integration.disabledByOwnerAt.toISOString(),
      });
      return this.skipped(providerKey, "DISABLED", startedAt, request.jobId, request.mode, request.trigger);
    }
    // A merely un-adopted row (configured, never switched on) still only blocks
    // the scheduler - a manual run is how you try a provider out.
    if (integration !== null && !integration.enabled && request.trigger === "SCHEDULED") {
      return this.skipped(providerKey, "DISABLED", startedAt, request.jobId, request.mode, request.trigger);
    }
    if (
      request.force !== true &&
      request.trigger === "SCHEDULED" &&
      integration?.backoffUntil != null &&
      integration.backoffUntil.getTime() > startedAt.getTime()
    ) {
      return this.skipped(providerKey, "IN_BACKOFF", startedAt, request.jobId, request.mode, request.trigger);
    }

    // The advisory lock is the real mutex. Non-blocking: if a run is already
    // in flight we report that instead of queueing behind it.
    const locked = await withProviderLock(prisma, providerKey, async () =>
      this.runLocked(request, adapter.syncs, startedAt),
    );

    if (!locked.ran) {
      logger.info("sync skipped: another run holds the lock", { provider: providerKey });
      return this.skipped(providerKey, "LOCK_HELD", startedAt, request.jobId, request.mode, request.trigger);
    }
    return locked.result;
  }

  /**
   * Records a skip.
   *
   * When the caller pre-minted a job id, a SKIPPED row is written for it, so
   * `GET /sync/jobs/{id}` answers for every id POST /sync handed out instead
   * of 404-ing on the ones that never ran.
   */
  private async skipped(
    provider: ProviderKey,
    skipReason: SkipReason,
    startedAt: Date,
    jobId: string | undefined,
    mode: "FULL_BACKFILL" | "INCREMENTAL",
    trigger: SyncTrigger,
  ): Promise<SyncRunResult> {
    const finishedAt = this.now();
    if (jobId !== undefined) {
      await this.options.prisma.syncJob
        .create({
          data: {
            id: jobId,
            provider: provider as Provider,
            mode: mode as DbSyncMode,
            trigger,
            status: "SKIPPED",
            startedAt,
            finishedAt,
            durationMs: finishedAt.getTime() - startedAt.getTime(),
            errorKind: skipReason,
            errorMessage: `Sync skipped: ${skipReason}`,
          },
        })
        .catch(() => undefined);
    }
    return {
      provider,
      syncJobId: jobId ?? null,
      status: "SKIPPED",
      skipReason,
      capabilities: [],
      durationMs: finishedAt.getTime() - startedAt.getTime(),
    };
  }

  private async runLocked(
    request: RunRequest,
    allSyncs: readonly AnyCapabilitySync[],
    startedAt: Date,
  ): Promise<SyncRunResult> {
    const { prisma, logger } = this.options;
    const provider = request.provider as Provider;

    // We hold the lock, so any RUNNING row belongs to a process that died.
    // Reconciling here is what stops a crash from blocking every future run
    // via the partial unique index.
    await this.reconcileStaleJobs(provider);

    const selected =
      request.capabilities === undefined || request.capabilities.length === 0
        ? allSyncs
        : allSyncs.filter((sync) => request.capabilities?.includes(sync.capability) === true);

    const job = await prisma.syncJob.create({
      data: {
        ...(request.jobId !== undefined ? { id: request.jobId } : {}),
        provider,
        mode: request.mode as DbSyncMode,
        trigger: request.trigger,
        status: "RUNNING",
        startedAt,
        windowStart: this.windowStart(request.mode),
        windowEnd: startedAt,
      },
    });

    const syncLogger = new SyncLogger({
      prisma,
      syncJobId: job.id,
      provider,
      logger: logger.child({ syncJobId: job.id, provider }),
    });

    // Live progress, so a long backfill is observable and a crashed job keeps
    // the counters it earned.
    const progress = new ProgressWriter(prisma, job.id, logger);
    await prisma.syncJob
      .update({
        where: { id: job.id },
        data: { capabilitiesTotal: selected.length, heartbeatAt: startedAt },
      })
      .catch(() => undefined);

    syncLogger.info("start", `sync started (${request.mode}, ${request.trigger})`, {
      capabilities: selected.map((sync) => sync.capability),
    });

    const outcomes: CapabilityOutcome[] = [];
    for (const sync of selected) {
      if (request.signal?.aborted === true) {
        syncLogger.warn("abort", "shutdown requested; stopping before next capability", {
          capability: sync.capability,
        });
        break;
      }
      outcomes.push(await this.runCapability(sync, request, provider, syncLogger, progress));
      progress.completed += 1;
      await progress.maybeFlush(true);
      // Flush log lines per capability rather than only at the end, so a long
      // run is inspectable through GET /sync/jobs/{id} while it is still going.
      await syncLogger.flush();
    }

    const failed = outcomes.filter((outcome) => !outcome.ok);
    const aborted = request.signal?.aborted === true;

    // A credential failure is global to the provider, not local to one
    // capability: the token is simply unusable. Without this rule a bad token
    // reports PARTIAL_SUCCESS, because capabilities with nothing to do (no
    // repositories synced yet, so no commits to list) succeed vacuously - and
    // an operator reads PARTIAL_SUCCESS as "mostly fine".
    const credentialFailure = failed.some(
      (outcome) => outcome.errorKind === "UNAUTHORIZED" || outcome.errorKind === "FORBIDDEN",
    );

    // Same reasoning one step earlier in the chain: if the capability that
    // resolves the configured handle to an account failed, we do not know whose
    // data this run collected, so no part of it can be called a success.
    const identityFailure = failed.some((outcome) =>
      selected.some(
        (sync) => sync.capability === outcome.capability && sync.identityCritical === true,
      ),
    );

    const status: SyncStatus = credentialFailure || identityFailure
      ? "FAILED"
      : failed.length === 0
        ? aborted
          ? "PARTIAL_SUCCESS"
          : "SUCCESS"
        : failed.length === outcomes.length && outcomes.length > 0
          ? "FAILED"
          : "PARTIAL_SUCCESS";

    const finishedAt = this.now();
    const totals = outcomes.reduce(
      (acc, outcome) => ({
        fetched: acc.fetched + outcome.fetched,
        created: acc.created + outcome.created,
        updated: acc.updated + outcome.updated,
        skipped: acc.skipped + outcome.skipped,
        failed: acc.failed + outcome.failed,
      }),
      { fetched: 0, created: 0, updated: 0, skipped: 0, failed: 0 },
    );

    await prisma.syncJob.update({
      where: { id: job.id },
      data: {
        status,
        finishedAt,
        durationMs: finishedAt.getTime() - startedAt.getTime(),
        recordsFetched: totals.fetched,
        recordsCreated: totals.created,
        recordsUpdated: totals.updated,
        recordsSkipped: totals.skipped,
        recordsFailed: totals.failed,
        // Cleared so a finished job does not look like it is still working on
        // something, while capabilitiesCompleted keeps the diagnostic value.
        currentCapability: null,
        capabilitiesCompleted: outcomes.length,
        heartbeatAt: finishedAt,
        degradedCapabilities: failed.map((outcome) => outcome.capability),
        ...(failed[0]?.errorKind !== undefined ? { errorKind: failed[0].errorKind } : {}),
        ...(failed[0]?.errorMessage !== undefined
          ? { errorMessage: failed[0].errorMessage }
          : {}),
      },
    });

    // A provider counts as healthy if anything succeeded: partial data is
    // still progress, and refusing to record it would make the next run
    // redo work it did not need to.
    const anySuccess = outcomes.some((outcome) => outcome.ok);
    await this.updateIntegrationHealth(provider, anySuccess, failed, finishedAt);

    syncLogger.info("done", `sync ${status}`, { ...totals, status });
    await syncLogger.flush();

    return {
      provider: request.provider,
      syncJobId: job.id,
      status,
      capabilities: outcomes,
      durationMs: finishedAt.getTime() - startedAt.getTime(),
    };
  }

  private async runCapability(
    sync: AnyCapabilitySync,
    request: RunRequest,
    provider: Provider,
    syncLogger: SyncLogger,
    progress: ProgressWriter,
  ): Promise<CapabilityOutcome> {
    const { prisma } = this.options;
    const capability = sync.capability;

    let batches = 0;
    // Collected rather than min/maxed in place: narrowing a reassigned `let`
    // across the fetch loop is not worth fighting, and the union is taken once
    // after the walk.
    const reportedSwept: Array<{ from: LocalDate; to: LocalDate }> = [];
    let fetched = 0;
    let created = 0;
    let updated = 0;
    let skippedRows = 0;
    let failedRows = 0;

    progress.capability = capability;
    await progress.maybeFlush(true);

    const state = await readCapabilityState(prisma, provider, capability);
    let cursor = request.mode === "FULL_BACKFILL" ? null : state.cursor;

    const ctx: SyncContext = {
      mode: request.mode,
      cursor,
      window: { start: this.windowStart(request.mode), end: this.now() },
      timeZone: this.options.timeZone,
      logger: syncLogger,
      ...(request.signal !== undefined ? { signal: request.signal } : { signal: neverAbort() }),
    };

    syncLogger.info(capability, "capability started", {
      mode: request.mode,
      hasCursor: cursor !== null,
    });

    let attempt = 0;
    for (;;) {
      attempt += 1;
      try {
        for await (const rawBatch of sync.fetch(ctx)) {
          if (request.signal?.aborted === true) {
            throw new ProviderError("ABORTED", "Sync aborted during fetch");
          }

          batches += 1;
          fetched += rawBatch.items.length;

          // Union of what the batches actually asked for, when they say. Only
          // a capability knows whether it narrowed its own fetch.
          if (rawBatch.sweptRange !== undefined) {
            reportedSwept.push(rawBatch.sweptRange);
          }

          const normalized = sync.normalize(rawBatch, { ...ctx, cursor });
          const nextCursor = sync.nextCursor(normalized, cursor);

          // ONE transaction: provider rows + activity projection + cursor and
          // coverage. This is the invariant the whole engine exists to keep.
          const stats = await prisma.$transaction(async (tx) => {
            const persisted = await sync.persist(normalized, tx);
            await this.persistActivityEvents(tx, provider, normalized.events);
            await upsertCoverage(tx, provider, capability, {
              coverageKind: (sync.coverageKind ?? "EVENT_HISTORY") as DbCoverageKind,
              // Only written when the adapter actually returned one. The
              // CapabilitySync contract says null means "leave it unchanged",
              // and passing it through here overwrote the stored watermark
              // with null instead - so a capability that conditionally has
              // nothing new to report would silently erase the position it had
              // already earned. Found by the restart-recovery test.
              ...(nextCursor !== null ? { cursor: nextCursor } : {}),
              observedFrom: normalized.observedRange?.from ?? null,
              observedTo: normalized.observedRange?.to ?? null,
              ...(sync.historyLimitReason !== undefined
                ? { historyLimitReason: sync.historyLimitReason }
                : {}),
            });
            return persisted;
          }, {
            maxWait: 10_000,
            timeout: provider === "CODEFORCES" &&
              capability === "submissions" ? 60_000 : 5_000,
          });

          created += stats.created;
          updated += stats.updated;
          skippedRows += stats.skipped;
          failedRows += stats.failed;
          // Same rule in memory: null did not clear it, so keep what we had.
          cursor = nextCursor ?? cursor;

          progress.add(stats, rawBatch.items.length);
          await progress.maybeFlush();

          if (rawBatch.degraded !== undefined) {
            syncLogger.warn(capability, "provider served this batch partially", {
              reason: rawBatch.degraded.reason,
            });
          }
        }

        // Fetch completed without throwing.
        //
        // Record coverage for the WINDOW WE ASKED FOR, not only the dates rows
        // were found on. A capability that successfully synced a window and
        // found nothing genuinely HAS coverage for it - without this, "you did
        // nothing that week" is indistinguishable from "we never looked", and
        // the API reports NEVER_SYNCED for a capability that ran fine and was
        // simply empty (requirement 4).
        //
        // Coverage only ever widens (LEAST/GREATEST in upsertCoverage), so this
        // can never narrow what a batch's observedRange already recorded.
        // WHAT MAY A CAPABILITY CLAIM TO COVER?
        //
        // Only DAILY_COVERAGE may claim the requested window, because only it
        // produces one verified record per day: every day in the window is
        // either a measurement or an explicit gap.
        //
        // SNAPSHOT, LIFETIME_REPORTED and EVENT_HISTORY must not. A profile
        // snapshot taken today holds one current value, so claiming the 90-day
        // request asserts three months of profile history that was never
        // stored; itemised events asking for 90 days and seeing 3 cover 3.
        // Those kinds take their coverage solely from the dates observed in
        // the data, via each batch's observedRange (requirement 11).
        const coverageKind = sync.coverageKind ?? "EVENT_HISTORY";
        // The window we LOOKED at, recorded for every kind that has one. This
        // is what makes "no rows on this day" readable as a measured zero
        // rather than as a blank, without letting any kind but DAILY_COVERAGE
        // claim the window as data it holds.
        // What the capability actually swept when it reported it, otherwise the
        // window it was asked for.
        const sweptFroms = reportedSwept.map((range) => range.from).sort();
        const sweptTos = reportedSwept.map((range) => range.to).sort();
        const sweptFrom =
          sweptFroms[0] ?? toLocalDate(ctx.window.start, this.options.timeZone);
        const sweptTo =
          sweptTos[sweptTos.length - 1] ?? toLocalDate(ctx.window.end, this.options.timeZone);
        if (coverageKind === "DAILY_COVERAGE") {
          await upsertCoverage(prisma, provider, capability, {
            coverageKind,
            observedFrom: sweptFrom,
            observedTo: sweptTo,
            sweptFrom,
            sweptTo,
            ...(request.mode === "FULL_BACKFILL" ? { backfillCompleted: true } : {}),
          });
        } else if (coverageKind === "EVENT_HISTORY") {
          await upsertCoverage(prisma, provider, capability, {
            coverageKind,
            sweptFrom,
            sweptTo,
            ...(request.mode === "FULL_BACKFILL" ? { backfillCompleted: true } : {}),
          });
        } else {
          // SNAPSHOT / LIFETIME_REPORTED: a snapshot looks at "now", not at a
          // range, so it sweeps no window and claims none.
          await upsertCoverage(prisma, provider, capability, {
            coverageKind,
            ...(request.mode === "FULL_BACKFILL" ? { backfillCompleted: true } : {}),
          });
        }
        if (
          provider === "CODEFORCES" &&
          capability === "submissions"
        ) {
          if (reportedSwept.length > 0 && failedRows === 0) {
            await resolveGapsWithin(
              prisma,
              provider,
              capability,
              sweptFrom,
              sweptTo,
              "SYNC_FAILED",
            );
          }
        } else if (
          state.earliestSyncedDate !== null &&
          state.latestSyncedDate !== null
        ) {
          await resolveGapsWithin(
            prisma,
            provider,
            capability,
            state.earliestSyncedDate,
            state.latestSyncedDate,
          );
        }

        syncLogger.info(capability, "capability finished", {
          batches,
          fetched,
          created,
          updated,
        });
        return {
          capability,
          ok: true,
          batches,
          fetched,
          created,
          updated,
          skipped: skippedRows,
          failed: failedRows,
        };
      } catch (error) {
        const providerError =
          error instanceof ProviderError
            ? error
            : new ProviderError("UNKNOWN", describe(error), { cause: error });

        const canRetry =
          isRetryable(providerError.kind) &&
          attempt < this.options.maxAttempts &&
          request.signal?.aborted !== true;

        syncLogger.warn(capability, `capability attempt ${attempt} failed`, {
          kind: providerError.kind,
          status: providerError.status,
          willRetry: canRetry,
          // The message is sanitised before storage; tokens cannot survive it.
          detail: providerError.message,
        });

        if (!canRetry) {
          // Record what we now know we are missing, so the API reports a gap
          // rather than implying the absent window is zero activity.
          await this.recordFailureGap(provider, capability, providerError).catch(() => undefined);

          syncLogger.error(capability, "capability failed", {
            kind: providerError.kind,
            attempts: attempt,
          });
          return {
            capability,
            ok: false,
            batches,
            fetched,
            created,
            updated,
            skipped: skippedRows,
            failed: failedRows,
            errorKind: providerError.kind,
            errorMessage: providerError.message,
          };
        }

        const delay = nextAttemptDelayMs(providerError, attempt, this.options.backoff, this.now());
        syncLogger.info(capability, `retrying in ${Math.round(delay / 1000)}s`, { attempt });
        await this.sleep(delay, request.signal);
        // Resume from the last COMMITTED cursor, not from the start.
        Object.assign(ctx, { cursor });
      }
    }
  }

  /**
   * Writes the domain-neutral activity projection.
   *
   * Lives in the engine, not in adapters: every provider produces these, and
   * the uniqueness rule (provider, type, external_ref) must be identical
   * everywhere for idempotency to hold.
   */
  private async persistActivityEvents(
    tx: Prisma.TransactionClient,
    provider: Provider,
    events: readonly NormalizedEvent[],
  ): Promise<void> {
    if (events.length === 0) return;

    await tx.activityEvent.createMany({
      data: events.map((event) => ({
        provider,
        domain: event.domain as ActivityDomain,
        type: event.type,
        externalRef: event.externalRef,
        occurredAt: event.occurredAt,
        localDate: localDateToDbDate(event.localDate),
        title: event.title,
        description: event.description ?? null,
        url: event.url ?? null,
        quantity: event.quantity,
        unit: event.unit,
        isPrivate: event.isPrivate,
        timestampPrecision: (event.timestampPrecision ?? "EXACT") as TimestampPrecision,
        provenance: (event.provenance ?? "PROVIDER_EVENT") as EventProvenance,
        // Real provenance. This was the literal string "provider", which named
        // no table and could not be followed back to any row.
        sourceTable: event.sourceTable ?? "unknown",
        sourceId: event.sourceId ?? event.externalRef,
        providerMetadata: sanitizeMetadata(event.providerMetadata ?? {})
          .value as Prisma.InputJsonValue,
      })),
      // Re-syncing a window must not duplicate. The unique constraint is the
      // guarantee; skipDuplicates makes it silent rather than fatal.
      skipDuplicates: true,
    });
  }

  private async recordFailureGap(
    provider: Provider,
    capability: string,
    error: ProviderError,
  ): Promise<void> {
    const state = await readCapabilityState(this.options.prisma, provider, capability);
    // Only meaningful once we know where coverage ends; before that the whole
    // range is already reported as NEVER_SYNCED.
    if (state.latestSyncedDate === null) return;

    const reason =
      error.kind === "RATE_LIMITED" || error.kind === "SECONDARY_RATE_LIMITED"
        ? "RATE_LIMITED"
        : error.kind === "NOT_FOUND"
          ? "NOT_SUPPORTED_BY_PROVIDER"
          : error.kind === "UNAUTHORIZED" || error.kind === "FORBIDDEN"
            ? "PROVIDER_UNAVAILABLE"
            : "SYNC_FAILED";

    await recordCoverageGap(this.options.prisma, provider, capability, {
      startDate: state.latestSyncedDate,
      endDate: this.todayLocal(),
      reason,
      detail: `${error.kind}: ${error.message}`.slice(0, 500),
    });
  }

  private async reconcileStaleJobs(provider: Provider): Promise<void> {
    const stale = await this.options.prisma.syncJob.updateMany({
      where: { provider, status: "RUNNING" },
      data: {
        status: "FAILED",
        errorKind: "ABANDONED",
        errorMessage:
          "Marked failed because a new run acquired the provider lock, " +
          "so this job's process is no longer alive.",
        finishedAt: this.now(),
      },
    });
    if (stale.count > 0) {
      this.options.logger.warn("reconciled abandoned sync jobs", {
        provider,
        count: stale.count,
      });
    }
  }

  private async updateIntegrationHealth(
    provider: Provider,
    anySuccess: boolean,
    failed: readonly CapabilityOutcome[],
    at: Date,
  ): Promise<void> {
    const { prisma } = this.options;
    const existing = await prisma.integration.findUnique({ where: { provider } });
    if (existing === null) return;

    if (failed.length === 0) {
      await prisma.integration.update({
        where: { provider },
        data: {
          lastAttemptedSyncAt: at,
          lastSuccessfulSyncAt: at,
          consecutiveFailures: 0,
          backoffUntil: null,
          lastErrorMessage: null,
        },
      });
      return;
    }

    const consecutiveFailures = anySuccess ? 1 : existing.consecutiveFailures + 1;
    await prisma.integration.update({
      where: { provider },
      data: {
        lastAttemptedSyncAt: at,
        ...(anySuccess ? { lastSuccessfulSyncAt: at } : {}),
        consecutiveFailures,
        backoffUntil: providerBackoffUntil(consecutiveFailures, this.options.backoff, at),
        lastErrorMessage: `${failed[0]?.errorKind ?? "UNKNOWN"}: ${
          failed[0]?.errorMessage ?? "capability failed"
        }`.slice(0, 1000),
      },
    });
  }

  private windowStart(mode: "FULL_BACKFILL" | "INCREMENTAL"): Date {
    if (mode === "FULL_BACKFILL" && this.options.backfillStartDate !== undefined) {
      return new Date(`${this.options.backfillStartDate}T00:00:00.000Z`);
    }
    if (mode === "FULL_BACKFILL") {
      // GitHub predates this; adapters narrow it to the account creation date.
      return new Date("2008-01-01T00:00:00.000Z");
    }
    // Incremental runs re-read a small overlap so an event written moments
    // after the last cursor is not missed.
    return new Date(this.now().getTime() - 3 * 86_400_000);
  }

  private todayLocal(): LocalDate {
    const formatter = new Intl.DateTimeFormat("en-CA", {
      timeZone: this.options.timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
    return formatter.format(this.now()) as LocalDate;
  }
}

function describe(error: unknown): string {
  if (error instanceof Error) return error.message;
  return typeof error === "string" ? error : "Unknown error";
}

function neverAbort(): AbortSignal {
  return new AbortController().signal;
}
