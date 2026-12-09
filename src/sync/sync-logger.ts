/**
 * Per-job structured logging into sync_logs.
 *
 * Writes are buffered and flushed, for two reasons: a sync emits far more log
 * lines than database round-trips should cost, and a logger that awaits a
 * write per line turns logging into the bottleneck of the sync.
 *
 * Every `meta` payload passes through the metadata sanitiser before it is
 * stored, so a provider error containing a token cannot land in the database.
 */
import type { PrismaClient } from "../db/client.ts";
import type { Prisma } from "../generated/prisma/client.ts";
import type { LogLevel, Provider } from "../generated/prisma/enums.ts";
import type { Logger } from "../lib/logger.ts";
import { sanitizeMetadata } from "../lib/metadata.ts";
import type { StepLogger } from "../providers/types.ts";

interface PendingLine {
  level: LogLevel;
  step: string;
  message: string;
  meta: Record<string, unknown> | null;
  createdAt: Date;
}

export interface SyncLoggerOptions {
  readonly prisma: PrismaClient;
  readonly syncJobId: string;
  readonly provider: string;
  /** Console logger; sync logs are mirrored to it for live visibility. */
  readonly logger: Logger;
  readonly flushEvery?: number;
}

export class SyncLogger implements StepLogger {
  private readonly buffer: PendingLine[] = [];
  private readonly options: SyncLoggerOptions;
  private readonly flushEvery: number;

  constructor(options: SyncLoggerOptions) {
    this.options = options;
    this.flushEvery = options.flushEvery ?? 25;
  }

  debug(step: string, message: string, meta?: Record<string, unknown>): void {
    this.push("DEBUG", step, message, meta);
  }

  info(step: string, message: string, meta?: Record<string, unknown>): void {
    this.push("INFO", step, message, meta);
  }

  warn(step: string, message: string, meta?: Record<string, unknown>): void {
    this.push("WARN", step, message, meta);
  }

  error(step: string, message: string, meta?: Record<string, unknown>): void {
    this.push("ERROR", step, message, meta);
  }

  private push(
    level: LogLevel,
    step: string,
    message: string,
    meta?: Record<string, unknown>,
  ): void {
    const sanitized = meta === undefined ? null : sanitizeMetadata(meta).value;

    this.buffer.push({
      level,
      step,
      message,
      meta: sanitized,
      createdAt: new Date(),
    });

    // Mirror to the process logger, which applies its own redaction.
    const consoleMeta = { step, ...(meta ?? {}) };
    if (level === "ERROR") this.options.logger.error(message, consoleMeta);
    else if (level === "WARN") this.options.logger.warn(message, consoleMeta);
    else if (level === "INFO") this.options.logger.info(message, consoleMeta);
    else this.options.logger.debug(message, consoleMeta);

    if (this.buffer.length >= this.flushEvery) void this.flush();
  }

  /**
   * Persists buffered lines. Never throws: losing a log line must not fail a
   * sync that otherwise succeeded, and the console mirror means the
   * information is not lost entirely.
   */
  async flush(): Promise<void> {
    if (this.buffer.length === 0) return;
    const lines = this.buffer.splice(0, this.buffer.length);
    try {
      await this.options.prisma.syncLog.createMany({
        data: lines.map((line) => ({
          syncJobId: this.options.syncJobId,
          provider: this.options.provider as Provider,
          level: line.level,
          step: line.step,
          message: line.message,
          meta: line.meta === null ? undefined : (line.meta as Prisma.InputJsonValue),
          createdAt: line.createdAt,
        })),
      });
    } catch (error) {
      this.options.logger.warn("could not persist sync log lines", {
        dropped: lines.length,
        error,
      });
    }
  }
}

/** A StepLogger that only mirrors to the console. For tests and dry runs. */
export function consoleStepLogger(logger: Logger): StepLogger {
  return {
    debug: (step, message, meta) => logger.debug(message, { step, ...(meta ?? {}) }),
    info: (step, message, meta) => logger.info(message, { step, ...(meta ?? {}) }),
    warn: (step, message, meta) => logger.warn(message, { step, ...(meta ?? {}) }),
    error: (step, message, meta) => logger.error(message, { step, ...(meta ?? {}) }),
  };
}
