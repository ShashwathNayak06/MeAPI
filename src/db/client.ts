/**
 * Database access.
 *
 * Prisma 7 has no Rust query engine and no `url` in the schema, so the
 * connection is supplied here through the `pg` driver adapter (decision D14).
 * One consequence worth knowing: the pool is ours, so pool sizing and
 * statement timeouts are configured in this file rather than in a connection
 * string Prisma owns.
 */
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../generated/prisma/client.ts";

export type { PrismaClient };

export interface DatabaseOptions {
  readonly databaseUrl: string;
  readonly maxConnections?: number;
  /** Aborts runaway queries rather than holding a connection indefinitely. */
  readonly statementTimeoutMs?: number;
  readonly connectionTimeoutMs?: number;
}

export function createPrismaClient(options: DatabaseOptions): PrismaClient {
  const adapter = new PrismaPg({
    connectionString: options.databaseUrl,
    max: options.maxConnections ?? 10,
    statement_timeout: options.statementTimeoutMs ?? 15_000,
    connectionTimeoutMillis: options.connectionTimeoutMs ?? 5_000,
  });
  return new PrismaClient({ adapter });
}

let singleton: PrismaClient | null = null;

export function getPrisma(databaseUrl: string): PrismaClient {
  singleton ??= createPrismaClient({ databaseUrl });
  return singleton;
}

export async function disconnectPrisma(): Promise<void> {
  if (singleton !== null) {
    await singleton.$disconnect();
    singleton = null;
  }
}

export type DatabaseHealth =
  | { readonly ok: true; readonly latencyMs: number; readonly serverVersion: string | null }
  | { readonly ok: false; readonly latencyMs: number; readonly error: string };

/**
 * Liveness probe.
 *
 * Runs a real query rather than checking whether a pool object exists: a
 * connection pool happily reports itself constructed while the database is
 * unreachable. Errors are stringified here, and the caller is responsible for
 * not leaking the connection string - which is why only `error.message` is
 * kept, never the pg error's `.connectionParameters`.
 */
export async function checkDatabaseHealth(
  prisma: PrismaClient,
  timeoutMs = 3_000,
): Promise<DatabaseHealth> {
  const startedAt = performance.now();
  try {
    const probe = prisma.$queryRaw<Array<{ version: string }>>`SELECT version() AS version`;
    const rows = await withTimeout(probe, timeoutMs);
    const latencyMs = Math.round(performance.now() - startedAt);
    return {
      ok: true,
      latencyMs,
      serverVersion: rows[0]?.version ?? null,
    };
  } catch (error) {
    return {
      ok: false,
      latencyMs: Math.round(performance.now() - startedAt),
      error: error instanceof Error ? error.message : "Unknown database error",
    };
  }
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error(`Database probe timed out after ${timeoutMs}ms`)),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
