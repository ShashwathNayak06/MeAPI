/**
 * Process entrypoint.
 *
 * Boot order is deliberate: validate configuration, then connect, then serve.
 * A misconfigured process exits with a readable message instead of starting and
 * failing on the first request.
 *
 * The scheduler is not started here yet - it arrives with the sync engine in
 * Phase 3. SYNC_SCHEDULER_ENABLED is already validated so the switch exists
 * before the thing it switches.
 */
import { createApp } from "./app.ts";
import { EnvValidationError, getEnv } from "./config/env.ts";
import { checkDatabaseHealth, disconnectPrisma, getPrisma } from "./db/client.ts";
import { createLogger } from "./lib/logger.ts";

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

  // Probe once at boot so a bad connection is reported immediately and
  // explicitly, rather than surfacing as a confusing 500 later. This is a
  // warning, not a fatal error: the API should still start and serve /health
  // so an operator can see what is wrong.
  const health = await checkDatabaseHealth(prisma);
  if (health.ok) {
    logger.info("database connected", { latencyMs: health.latencyMs });
  } else {
    logger.error("database unreachable at boot", { error: health.error });
  }

  const { app } = createApp({ env, prisma, logger });

  const server = Bun.serve({
    port: env.PORT,
    fetch: app.fetch,
  });

  logger.info("listening", {
    url: `http://localhost:${server.port}`,
    docs: `http://localhost:${server.port}/docs`,
    timezone: env.APP_TIMEZONE,
    nodeEnv: env.NODE_ENV,
    schedulerEnabled: env.SYNC_SCHEDULER_ENABLED,
  });

  const shutdown = async (signal: string): Promise<void> => {
    logger.info("shutting down", { signal });
    await server.stop(true);
    await disconnectPrisma();
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

await main();
