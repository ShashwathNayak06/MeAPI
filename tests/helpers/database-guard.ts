/**
 * Guard rails that stop the test suite destroying real data.
 *
 * Integration tests TRUNCATE tables. Before this existed, they ran against
 * whatever `DATABASE_URL` pointed at, and a single `bun test` silently wiped
 * real synced GitHub data mid-session. That must be impossible, not merely
 * unlikely, so there are three independent layers:
 *
 *   1. `resolveTestDatabaseUrl()` - TEST_DATABASE_URL is REQUIRED. No
 *      derivation, no fallback, no guessing: a missing value fails loudly.
 *   2. It must differ from DATABASE_URL, compared on host+port+database, so
 *      the same database spelled two ways cannot sneak through.
 *   3. `assertTestDatabase()` asks the live connection `SELECT
 *      current_database()` and refuses to proceed unless that name matches the
 *      configured test database. This is the layer that holds even if a test
 *      constructs its own client, because it checks the connection rather than
 *      the configuration.
 *
 * Every destructive helper calls layer 3 immediately before writing.
 */

export class TestDatabaseConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TestDatabaseConfigError";
  }
}

interface Identity {
  readonly host: string;
  readonly port: string;
  readonly database: string;
}

function identify(raw: string, label: string): Identity {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new TestDatabaseConfigError(`${label} is not a valid URL`);
  }
  const database = url.pathname.replace(/^\//, "");
  if (database === "") {
    throw new TestDatabaseConfigError(`${label} names no database`);
  }
  return {
    host: url.hostname.toLowerCase(),
    // Postgres' default, so two spellings of the same server compare equal.
    port: url.port === "" ? "5432" : url.port,
    database,
  };
}

/**
 * The database the tests may destroy.
 *
 * Deliberately strict: TEST_DATABASE_URL must be set explicitly. Auto-deriving
 * `<dev>_test` would be convenient, but convenience is how a destructive
 * default gets reintroduced - an operator who mistypes the variable name would
 * silently get the dev database back.
 */
export function resolveTestDatabaseUrl(
  env: Record<string, string | undefined> = process.env,
): string {
  const testUrl = env["TEST_DATABASE_URL"];
  if (testUrl === undefined || testUrl.trim() === "") {
    throw new TestDatabaseConfigError(
      "TEST_DATABASE_URL is not set.\n\n" +
        "Integration tests TRUNCATE tables, so they refuse to run without an " +
        "explicit, separate test database.\n" +
        "Add to .env:   TEST_DATABASE_URL=postgresql://meapi:meapi@localhost:5433/meapi_test?schema=public\n" +
        "Then run:      bun run db:test:setup",
    );
  }

  const devUrl = env["DATABASE_URL"];
  if (devUrl !== undefined && devUrl.trim() !== "") {
    const test = identify(testUrl, "TEST_DATABASE_URL");
    const dev = identify(devUrl, "DATABASE_URL");
    if (
      test.host === dev.host &&
      test.port === dev.port &&
      test.database === dev.database
    ) {
      throw new TestDatabaseConfigError(
        `TEST_DATABASE_URL resolves to the SAME database as DATABASE_URL ` +
          `(${dev.host}:${dev.port}/${dev.database}).\n` +
          "Running the suite would destroy development data. Point " +
          "TEST_DATABASE_URL at a separate database.",
      );
    }
  }

  return testUrl;
}

export function testDatabaseName(
  env: Record<string, string | undefined> = process.env,
): string {
  return identify(resolveTestDatabaseUrl(env), "TEST_DATABASE_URL").database;
}

/** Minimal surface so this works with a client or a transaction client. */
interface Queryable {
  $queryRaw<T = unknown>(query: TemplateStringsArray, ...values: unknown[]): Promise<T>;
}

/**
 * Refuses to continue unless the LIVE connection is the test database.
 *
 * Checks `current_database()` rather than trusting configuration: a test that
 * builds its own Prisma client, or an env var changed after boot, would defeat
 * a config-only check.
 */
export async function assertTestDatabase(prisma: Queryable): Promise<string> {
  const expected = testDatabaseName();
  const rows = await prisma.$queryRaw<Array<{ db: string }>>`
    SELECT current_database() AS db
  `;
  const actual = rows[0]?.db;

  if (actual === undefined) {
    throw new TestDatabaseConfigError(
      "Could not determine the connected database; refusing to run a destructive operation.",
    );
  }
  if (actual !== expected) {
    throw new TestDatabaseConfigError(
      `Refusing a destructive operation: connected to "${actual}" but the ` +
        `configured test database is "${expected}". This guard exists because ` +
        `the suite TRUNCATEs tables.`,
    );
  }
  return actual;
}
