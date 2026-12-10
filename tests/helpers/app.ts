/**
 * Integration test harness.
 *
 * Builds the real app against the real database. Nothing is mocked here -
 * mocking the database would defeat the purpose of these tests, which is to
 * catch the things unit tests structurally cannot: middleware ordering, Prisma
 * query validity against the actual schema, and real HTTP status codes.
 *
 * Tests run against a DEDICATED test database (TEST_DATABASE_URL), never the
 * development one - see database-guard.ts. API keys are created with a
 * recognisable name prefix and deleted in afterAll.
 */
import { createApp } from "../../src/app.ts";
import { parseEnv, type Env } from "../../src/config/env.ts";
import { createPrismaClient, type PrismaClient } from "../../src/db/client.ts";
import { generateApiKey } from "../../src/lib/api-keys.ts";
import { createSilentLogger } from "../../src/lib/logger.ts";
import type { AppDeps } from "../../src/http/types.ts";
import { assertTestDatabase, resolveTestDatabaseUrl } from "./database-guard.ts";

export const TEST_KEY_NAME_PREFIX = "__test__";

export interface Harness {
  readonly app: ReturnType<typeof createApp>["app"];
  readonly prisma: PrismaClient;
  readonly env: Env;
  readonly deps: AppDeps;
}

export function loadTestEnv(overrides: Record<string, string | undefined> = {}): Env {
  // Bun loads .env automatically, so DATABASE_URL is already present when the
  // developer has run through the README.
  return parseEnv({
    ...process.env,
    NODE_ENV: "test",
    LOG_LEVEL: "fatal",
    // Comfortably above any single test's request count so the limiter does
    // not interfere with assertions that are not about rate limiting.
    RATE_LIMIT_MAX: "10000",
    // Integration tests TRUNCATE tables, so they must never run against the
    // development database. resolveTestDatabaseUrl() REQUIRES an explicit
    // TEST_DATABASE_URL and refuses one that resolves to the dev database.
    DATABASE_URL: resolveTestDatabaseUrl(),
    ...overrides,
  });
}

export function createHarness(overrides: Record<string, string | undefined> = {}): Harness {
  const env = loadTestEnv(overrides);
  const prisma = createPrismaClient({ databaseUrl: env.DATABASE_URL });
  const deps: AppDeps = { env, prisma, logger: createSilentLogger() };
  const { app } = createApp(deps);
  return { app, prisma, env, deps };
}

/**
 * A harness pointed at a database that cannot be reached, for the connectivity
 * failure tests. The port is chosen to be closed rather than wrong-credentials,
 * so the failure is a connection failure and not an auth failure.
 */
export function createBrokenDatabaseHarness(): Harness {
  return createHarness({
    DATABASE_URL: "postgresql://nobody:nothing@127.0.0.1:1/meapi_does_not_exist",
  });
}

export interface TestKey {
  readonly raw: string;
  readonly id: string;
}

export async function createTestKey(
  prisma: PrismaClient,
  options: {
    scopes?: readonly string[];
    revoked?: boolean;
    expiresAt?: Date | null;
    name?: string;
  } = {},
): Promise<TestKey> {
  const generated = generateApiKey();
  const created = await prisma.apiKey.create({
    data: {
      name: `${TEST_KEY_NAME_PREFIX}${options.name ?? "key"}-${generated.keyPrefix}`,
      keyPrefix: generated.keyPrefix,
      keyHash: generated.keyHash,
      scopes: [...(options.scopes ?? ["read:all", "read:profile", "read:system"])],
      revokedAt: options.revoked === true ? new Date() : null,
      expiresAt: options.expiresAt ?? null,
    },
    select: { id: true },
  });
  return { raw: generated.key, id: created.id };
}

export async function deleteTestKeys(prisma: PrismaClient): Promise<void> {
  // Checks `current_database()` on this very connection before deleting.
  await assertTestDatabase(prisma);
  await prisma.apiKey.deleteMany({
    where: { name: { startsWith: TEST_KEY_NAME_PREFIX } },
  });
}

export function authHeaders(key: string): Record<string, string> {
  return { authorization: `Bearer ${key}` };
}
