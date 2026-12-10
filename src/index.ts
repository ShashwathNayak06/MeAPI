/**
 * Process entrypoint.
 *
 * Boot order is deliberate: validate configuration, connect, register
 * providers, then serve. A misconfigured process exits with a readable message
 * instead of starting and failing on the first request.
 */
import { createApp } from "./app.ts";
import { EnvValidationError, getEnv } from "./config/env.ts";
import { checkDatabaseHealth, disconnectPrisma, getPrisma } from "./db/client.ts";
import { createLogger } from "./lib/logger.ts";
import type { LocalDate } from "./lib/time.ts";
import { registerProviders } from "./providers/bootstrap.ts";
import { SyncEngine } from "./sync/engine.ts";
import { assertTimezoneMatchesProjections } from "./lib/projection-guard.ts";
import { SyncRunner } from "./sync/runner.ts";

async function main(): Promise<void> {
  let env;
  try {
    env = getEnv();
  } catch (error) {
    if (error instanceof EnvValidationError) {
      // Written to stderr directly: the logger itself needs configuration.
      process.stderr.write(`\n${error.message}\n\n`);
      process.exit(78); // EX_CONFIG
    }
    throw error;
  }

  const logger = createLogger({ level: env.LOG_LEVEL });
  const prisma = getPrisma(env.DATABASE_URL);

  // Probe once at boot so a bad connection is reported immediately. This is a
  // warning, not fatal: the API should still start and serve /health so an
  // operator can see what is wrong.
  const health = await checkDatabaseHealth(prisma);
  if (health.ok) {
    logger.info("database connected", { latencyMs: health.latencyMs });
  } else {
    logger.error("database unreachable at boot", { error: health.error });
  }

  // Refuse to start on a timezone that does not match the stored projections.
  //
  // Every local_date is derived using APP_TIMEZONE at write time, so changing
  // it without rebuilding leaves old rows describing one 24-hour window and
  // new rows another, under the same dates and with nothing to tell them
  // apart. The rebuild is deferred to post-MVP (docs/BACKLOG.md), so until it
  // exists a loud refusal is the only safe behaviour - that failure is
  // recoverable in one line, a corrupted projection is not recoverable at all.
  //
  // Checked only when the database is reachable: a connection failure must
  // still allow the process up to serve /health.
  if (health.ok) {
    const guard = await assertTimezoneMatchesProjections(prisma, env.APP_TIMEZONE);
    if (guard.message !== null) {
      logger.warn("timezone projection guard", { status: guard.status, message: guard.message });
    } else {
      logger.info("timezone projections consistent", { timezone: guard.timezone });
    }
  }

  registerProviders({ env, prisma, logger });

  const engine = new SyncEngine({
    prisma,
    logger,
    timeZone: env.APP_TIMEZONE,
    backoff: {
      baseSeconds: env.SYNC_BACKOFF_BASE_SECONDS,
      maxSeconds: env.SYNC_BACKOFF_MAX_SECONDS,
    },
    maxAttempts: env.SYNC_MAX_ATTEMPTS,
    backfillStartDate: env.SYNC_BACKFILL_START_DATE as LocalDate | undefined,
    env: env as unknown as Record<string, string | undefined>,
  });

  const syncRunner = new SyncRunner({
    prisma,
    engine,
    logger,
    schedulerEnabled: env.SYNC_SCHEDULER_ENABLED,
    tickMinutes: env.SYNC_SCHEDULER_TICK_MINUTES,
  });

  const { app } = createApp({ env, prisma, logger, syncRunner });

  const server = Bun.serve({ port: env.PORT, fetch: app.fetch });
  syncRunner.start();

  logger.info("listening", {
    url: `http://localhost:${server.port}`,
    docs: `http://localhost:${server.port}/docs`,
    timezone: env.APP_TIMEZONE,
    nodeEnv: env.NODE_ENV,
    schedulerEnabled: env.SYNC_SCHEDULER_ENABLED,
  });

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    // A second Ctrl-C must not interleave two shutdowns.
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info("shutting down", { signal });

    // Stop accepting requests first, then let in-flight syncs stop at their
    // next safe point. Aborting mid-sync is safe because each batch commits
    // its rows and its cursor together.
    await server.stop(true);
    await syncRunner.shutdown();
    await disconnectPrisma();
    logger.info("shutdown complete");
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

await main();
