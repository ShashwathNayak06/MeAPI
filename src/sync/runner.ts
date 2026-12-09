/**
 * Non-blocking sync dispatch, the in-process scheduler, and shutdown.
 *
 * `dispatch()` creates the job row synchronously, starts the run in the
 * background and returns the job id. The HTTP request therefore never waits on
 * a backfill that could take hours - an HTTP timeout must not be what decides
 * when a sync stops.
 *
 * No queue, no worker process (requirement: no Redis, no external queues). The
 * scheduler is a `setInterval` in this process, and the provider advisory lock
 * is what keeps two instances from colliding if there ever are two.
 */
import type { PrismaClient } from "../db/client.ts";
import type { Provider, SyncTrigger } from "../generated/prisma/enums.ts";
import type { Logger } from "../lib/logger.ts";
import { listProviderKeys } from "../providers/registry.ts";
import type { ProviderKey } from "../providers/types.ts";
import type { SyncEngine, SyncRunResult } from "./engine.ts";

export interface DispatchRequest {
  readonly provider: ProviderKey;
  readonly mode: "FULL_BACKFILL" | "INCREMENTAL";
  readonly trigger: SyncTrigger;
  readonly capabilities?: readonly string[];
  readonly force?: boolean;
}

export interface DispatchResult {
  readonly jobId: string | null;
  readonly provider: ProviderKey;
  readonly status: "ACCEPTED" | "ALREADY_RUNNING";
  readonly skipReason?: string;
  readonly message: string;
}

interface InFlight {
  readonly jobId: string;
  readonly provider: ProviderKey;
  readonly promise: Promise<SyncRunResult>;
  readonly controller: AbortController;
}

export interface SyncRunnerOptions {
  readonly prisma: PrismaClient;
  readonly engine: SyncEngine;
  readonly logger: Logger;
  readonly schedulerEnabled: boolean;
  /** Minutes between scheduler ticks. Each provider's own interval still applies. */
  readonly tickMinutes?: number;
}

export class SyncRunner {
  private readonly options: SyncRunnerOptions;
  private readonly running = new Map<ProviderKey, InFlight>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private shuttingDown = false;

  constructor(options: SyncRunnerOptions) {
    this.options = options;
  }

  /** Providers with a run in flight right now. */
  inFlight(): Array<{ provider: string; jobId: string }> {
    return [...this.running.values()].map((entry) => ({
      provider: entry.provider,
      jobId: entry.jobId,
    }));
  }

  /**
   * Starts a run and returns its job id immediately.
   *
   * Synchronous guard first: an in-process check rejects a duplicate request
   * before any database work. The advisory lock is still the authority - this
   * only avoids creating an orphan job row for an obvious duplicate.
   */
  dispatch(request: DispatchRequest): DispatchResult {
    if (this.shuttingDown) {
      return {
        jobId: null,
        provider: request.provider,
        status: "ALREADY_RUNNING",
        skipReason: "SHUTTING_DOWN",
        message: "The service is shutting down and is not accepting new syncs.",
      };
    }

    const existing = this.running.get(request.provider);
    if (existing !== undefined) {
      return {
        jobId: existing.jobId,
        provider: request.provider,
        status: "ALREADY_RUNNING",
        message: `A sync for ${request.provider} is already running as job ${existing.jobId}.`,
      };
    }

    const controller = new AbortController();
    // The id is minted here so it can be returned before the run begins.
    const jobId = crypto.randomUUID();

    const promise = this.options.engine
      .run({
        provider: request.provider,
        mode: request.mode,
        trigger: request.trigger,
        ...(request.capabilities !== undefined ? { capabilities: request.capabilities } : {}),
        ...(request.force !== undefined ? { force: request.force } : {}),
        signal: controller.signal,
        jobId,
      })
      .catch((error: unknown) => {
        // A throw here is an engine bug, not a provider failure; provider
        // failures are recorded as job rows. Log it and keep the process up.
        this.options.logger.error("sync run threw", { provider: request.provider, error });
        return {
          provider: request.provider,
          syncJobId: jobId,
          status: "FAILED" as const,
          capabilities: [],
          durationMs: 0,
        } satisfies SyncRunResult;
      })
      .finally(() => {
        this.running.delete(request.provider);
      });

    this.running.set(request.provider, { jobId, provider: request.provider, promise, controller });

    return {
      jobId,
      provider: request.provider,
      status: "ACCEPTED",
      message:
        `Sync accepted. Poll GET /api/v1/sync/jobs/${jobId} for progress; ` +
        `this endpoint does not wait for completion.`,
    };
  }

  /** Awaits a specific in-flight run. Used by tests and by shutdown. */
  async awaitProvider(provider: ProviderKey): Promise<SyncRunResult | null> {
    const entry = this.running.get(provider);
    return entry === undefined ? null : entry.promise;
  }

  async awaitAll(): Promise<void> {
    await Promise.allSettled([...this.running.values()].map((entry) => entry.promise));
  }

  /**
   * Starts the interval scheduler.
   *
   * The tick is cheap: it asks each provider whether it is due, and the engine
   * skips anything disabled, unconfigured or inside its backoff window.
   */
  start(): void {
    if (!this.options.schedulerEnabled) {
      this.options.logger.info("scheduler disabled", { reason: "SYNC_SCHEDULER_ENABLED=false" });
      return;
    }
    const tickMs = (this.options.tickMinutes ?? 5) * 60_000;
    this.timer = setInterval(() => void this.tick(), tickMs);
    // Do not hold the event loop open just for the scheduler.
    this.timer.unref?.();
    this.options.logger.info("scheduler started", { tickMinutes: this.options.tickMinutes ?? 5 });
  }

  async tick(): Promise<void> {
    if (this.shuttingDown) return;
    const now = new Date();

    for (const provider of listProviderKeys()) {
      if (this.running.has(provider)) continue;

      const integration = await this.options.prisma.integration.findUnique({
        where: { provider: provider as Provider },
      });
      if (integration === null || !integration.enabled) continue;

      const due =
        integration.lastSuccessfulSyncAt === null ||
        now.getTime() - integration.lastSuccessfulSyncAt.getTime() >=
          integration.syncIntervalMinutes * 60_000;
      if (!due) continue;

      // A provider that has never synced gets a backfill; after that,
      // incremental runs.
      const mode =
        integration.lastSuccessfulSyncAt === null ? "FULL_BACKFILL" : "INCREMENTAL";
      this.options.logger.info("scheduler dispatching sync", { provider, mode });
      this.dispatch({ provider, mode, trigger: "SCHEDULED" });
    }
  }

  /**
   * Graceful shutdown: stop scheduling, signal in-flight runs to stop at the
   * next safe point, and wait briefly for them.
   *
   * Aborting is safe precisely because each batch commits its rows and its
   * cursor together - a run stopped mid-backfill leaves committed data and a
   * cursor pointing at it, and the next run resumes from there.
   */
  async shutdown(graceMs = 10_000): Promise<void> {
    this.shuttingDown = true;
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }

    const inFlight = [...this.running.values()];
    if (inFlight.length === 0) return;

    this.options.logger.info("aborting in-flight syncs for shutdown", {
      count: inFlight.length,
    });
    for (const entry of inFlight) entry.controller.abort();

    await Promise.race([
      Promise.allSettled(inFlight.map((entry) => entry.promise)),
      new Promise((resolve) => setTimeout(resolve, graceMs)),
    ]);
  }
}
