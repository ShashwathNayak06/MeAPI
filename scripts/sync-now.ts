/**
 * Runs a synchronisation from the command line and waits for it.
 *
 *   bun run sync:now -- --provider github --mode full
 *   bun run sync:now -- --provider github --mode incremental
 *   bun run sync:now -- --provider github --capabilities repositories,commits
 *
 * This is the blocking counterpart to POST /api/v1/sync: the HTTP endpoint
 * returns a job id immediately because a backfill can outlast any request
 * timeout, whereas from a terminal waiting is what you actually want.
 *
 * It uses the same engine, registry and locking as the server, so running it
 * while the server is syncing is safe - the advisory lock makes one of them
 * skip rather than both writing.
 */
import { parseEnv } from "../src/config/env.ts";
import { createPrismaClient } from "../src/db/client.ts";
import { createLogger } from "../src/lib/logger.ts";
import type { LocalDate } from "../src/lib/time.ts";
import { registerProviders } from "../src/providers/bootstrap.ts";
import type { ProviderKey } from "../src/providers/types.ts";
import { SyncEngine } from "../src/sync/engine.ts";

function arg(name: string, fallback?: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  if (index === -1) return fallback;
  return process.argv[index + 1] ?? fallback;
}

const provider = (arg("provider", "github") ?? "github").toUpperCase() as ProviderKey;
const modeArg = (arg("mode", "incremental") ?? "incremental").toLowerCase();
const mode = modeArg.startsWith("full") ? "FULL_BACKFILL" : "INCREMENTAL";
const capabilities = arg("capabilities")?.split(",").map((value) => value.trim());

const env = parseEnv(process.env);
const logger = createLogger({ level: env.LOG_LEVEL });
const prisma = createPrismaClient({ databaseUrl: env.DATABASE_URL });

// Same guard as the server: a sync writes new projections, so running one
// under a changed timezone is exactly how the corruption would be introduced.
const { assertTimezoneMatchesProjections } = await import("../src/lib/projection-guard.ts");
const guard = await assertTimezoneMatchesProjections(prisma, env.APP_TIMEZONE);
if (guard.message !== null) process.stdout.write(`note: ${guard.message}
`);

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

// Ctrl-C aborts at the next safe point rather than killing mid-batch.
const controller = new AbortController();
process.on("SIGINT", () => {
  process.stdout.write("\nabort requested; stopping after the current batch...\n");
  controller.abort();
});

try {
  const started = Date.now();
  const result = await engine.run({
    provider,
    mode,
    trigger: "MANUAL",
    force: true,
    signal: controller.signal,
    ...(capabilities !== undefined ? { capabilities } : {}),
  });

  process.stdout.write(
    [
      "",
      `provider : ${result.provider}`,
      `mode     : ${mode}`,
      `status   : ${result.status}${result.skipReason !== undefined ? ` (${result.skipReason})` : ""}`,
      `job id   : ${result.syncJobId ?? "(none)"}`,
      `duration : ${(Date.now() - started) / 1000}s`,
      "",
      "capability        ok     fetched  created  updated  skipped  error",
      ...result.capabilities.map((outcome) =>
        [
          outcome.capability.padEnd(17),
          String(outcome.ok).padEnd(6),
          String(outcome.fetched).padStart(7),
          String(outcome.created).padStart(8),
          String(outcome.updated).padStart(8),
          String(outcome.skipped).padStart(8),
          outcome.errorKind === undefined ? "" : `  ${outcome.errorKind}`,
        ].join(""),
      ),
      "",
    ].join("\n"),
  );

  process.exitCode = result.status === "FAILED" ? 1 : 0;
} finally {
  await prisma.$disconnect();
}
