/**
 * Overlap prevention.
 *
 * Two layers, because either alone is insufficient:
 *
 *   1. A Postgres **session advisory lock** is the real mutex. Postgres
 *      releases it automatically when the session ends, so a hard crash
 *      (SIGKILL, container OOM) cannot leave a permanent lock behind.
 *   2. The partial unique index on sync_jobs (provider) WHERE status='RUNNING'
 *      is the durable, queryable record for GET /sync/status.
 *
 * A row-only approach deadlocks forever after a crash; an advisory-lock-only
 * approach is invisible to the API. Hence both.
 *
 * IMPORTANT: a session advisory lock belongs to one *connection*. With a
 * connection pool, the lock and its release must run on the same connection,
 * which is why this acquires an interactive transaction and holds it for the
 * duration of the critical section.
 */
import type { PrismaClient } from "../db/client.ts";

/** Namespace keeps our keys from colliding with anything else in the database. */
const LOCK_NAMESPACE = "meapi:sync:";

export interface LockHandle {
  readonly acquired: boolean;
  release(): Promise<void>;
}

type LockRow = { locked: boolean };

/**
 * Tries to take the per-provider sync lock without waiting.
 *
 * Non-blocking on purpose: if a sync is already running, the correct behaviour
 * is to skip this run and say so, not to queue a second one behind it.
 */
export async function acquireProviderLock(
  prisma: PrismaClient,
  provider: string,
): Promise<LockHandle> {
  const key = `${LOCK_NAMESPACE}${provider}`;

  // Each advisory lock needs its own dedicated connection, held for the
  // lifetime of the lock. An interactive $transaction gives us one.
  //
  // Two promises coordinate with it, so there is no polling and no race:
  //   - `acquiredSignal` reports the try-lock result out of the transaction.
  //   - `hold` keeps the transaction open until release() is called.
  let signalAcquired!: (value: boolean) => void;
  const acquiredSignal = new Promise<boolean>((resolve) => {
    signalAcquired = resolve;
  });

  let releaseHold!: () => void;
  const hold = new Promise<void>((resolve) => {
    releaseHold = resolve;
  });

  const transactionDone = prisma
    .$transaction(
      async (tx) => {
        const rows = await tx.$queryRaw<LockRow[]>`
          SELECT pg_try_advisory_xact_lock(hashtext(${key})) AS locked
        `;
        const locked = rows[0]?.locked === true;
        signalAcquired(locked);
        if (!locked) return;
        // An xact lock is released by commit or rollback, so ending the
        // process - however abruptly - frees it.
        await hold;
      },
      { timeout: 24 * 60 * 60 * 1000, maxWait: 10_000 },
    )
    .catch(() => {
      // Any transaction failure (including maxWait) means we hold no lock.
      // Resolving again is a no-op if the signal already fired.
      signalAcquired(false);
    });

  const acquired = await acquiredSignal;

  return {
    acquired,
    release: async () => {
      releaseHold();
      await transactionDone;
    },
  };
}

/**
 * Runs `body` while holding the provider lock, or returns `skipped` when
 * another run already holds it.
 */
export async function withProviderLock<T>(
  prisma: PrismaClient,
  provider: string,
  body: () => Promise<T>,
): Promise<{ ran: true; result: T } | { ran: false }> {
  const lock = await acquireProviderLock(prisma, provider);
  if (!lock.acquired) return { ran: false };
  try {
    return { ran: true, result: await body() };
  } finally {
    await lock.release();
  }
}
