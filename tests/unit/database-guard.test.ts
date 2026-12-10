/**
 * Tests for the guard that stops the suite destroying development data.
 *
 * This is the most consequential test file in the project: before the guard
 * existed, one `bun test` run silently truncated real synced GitHub data. Each
 * case here is a way that could happen again.
 */
import { describe, expect, test } from "bun:test";
import {
  assertTestDatabase,
  resolveTestDatabaseUrl,
  testDatabaseName,
  TestDatabaseConfigError,
} from "../helpers/database-guard.ts";

const DEV = "postgresql://meapi:meapi@localhost:5433/meapi?schema=public";
const TEST = "postgresql://meapi:meapi@localhost:5433/meapi_test?schema=public";

describe("resolveTestDatabaseUrl", () => {
  test("requires TEST_DATABASE_URL explicitly", () => {
    // No derivation and no fallback: a missing value must fail, not guess.
    // Guessing is how a destructive default gets reintroduced.
    expect(() => resolveTestDatabaseUrl({ DATABASE_URL: DEV })).toThrow(
      TestDatabaseConfigError,
    );
  });

  test("the failure message says what to do", () => {
    try {
      resolveTestDatabaseUrl({ DATABASE_URL: DEV });
      throw new Error("expected a throw");
    } catch (error) {
      const message = (error as Error).message;
      expect(message).toContain("TEST_DATABASE_URL");
      expect(message).toContain("db:test:setup");
    }
  });

  test("treats an empty or whitespace value as missing", () => {
    expect(() => resolveTestDatabaseUrl({ DATABASE_URL: DEV, TEST_DATABASE_URL: "" })).toThrow(
      TestDatabaseConfigError,
    );
    expect(() =>
      resolveTestDatabaseUrl({ DATABASE_URL: DEV, TEST_DATABASE_URL: "   " }),
    ).toThrow(TestDatabaseConfigError);
  });

  test("accepts a genuinely separate database", () => {
    expect(resolveTestDatabaseUrl({ DATABASE_URL: DEV, TEST_DATABASE_URL: TEST })).toBe(TEST);
  });

  test("refuses a test URL identical to the dev URL", () => {
    expect(() =>
      resolveTestDatabaseUrl({ DATABASE_URL: DEV, TEST_DATABASE_URL: DEV }),
    ).toThrow(TestDatabaseConfigError);
  });

  test("refuses the same database spelled differently", () => {
    // Different credentials and query string, same host/port/database. A naive
    // string comparison would allow this straight through.
    expect(() =>
      resolveTestDatabaseUrl({
        DATABASE_URL: "postgresql://a:b@localhost:5433/meapi",
        TEST_DATABASE_URL: "postgresql://x:y@localhost:5433/meapi?schema=public&foo=1",
      }),
    ).toThrow(TestDatabaseConfigError);
  });

  test("refuses explicit 5432 aliased against an implicit port", () => {
    // Postgres' default port means these address the same server.
    expect(() =>
      resolveTestDatabaseUrl({
        DATABASE_URL: "postgresql://u@localhost:5432/meapi",
        TEST_DATABASE_URL: "postgresql://u@localhost/meapi",
      }),
    ).toThrow(TestDatabaseConfigError);
  });

  test("allows the same database name on a different host or port", () => {
    // A separate server is a separate database, which is legitimate.
    expect(
      resolveTestDatabaseUrl({
        DATABASE_URL: "postgresql://u@localhost:5433/meapi",
        TEST_DATABASE_URL: "postgresql://u@localhost:5555/meapi",
      }),
    ).toBeDefined();
  });

  test("rejects a URL that names no database", () => {
    expect(() =>
      resolveTestDatabaseUrl({ DATABASE_URL: DEV, TEST_DATABASE_URL: "postgresql://u@localhost:5433" }),
    ).toThrow(TestDatabaseConfigError);
  });

  test("rejects a malformed URL", () => {
    expect(() =>
      resolveTestDatabaseUrl({ DATABASE_URL: DEV, TEST_DATABASE_URL: "not a url" }),
    ).toThrow(TestDatabaseConfigError);
  });

  test("works when DATABASE_URL is absent entirely", () => {
    // Nothing to collide with, so the test URL stands on its own.
    expect(resolveTestDatabaseUrl({ TEST_DATABASE_URL: TEST })).toBe(TEST);
  });
});

describe("testDatabaseName", () => {
  test("extracts the database name", () => {
    expect(testDatabaseName({ DATABASE_URL: DEV, TEST_DATABASE_URL: TEST })).toBe("meapi_test");
  });
});

describe("assertTestDatabase", () => {
  /** Stands in for a live connection reporting current_database(). */
  function connection(name: string) {
    return {
      $queryRaw: async <T>(): Promise<T> => [{ db: name }] as unknown as T,
    };
  }

  test("passes when the live connection is the test database", async () => {
    // Uses the real process env, which the suite has set to meapi_test.
    const expected = testDatabaseName();
    await expect(assertTestDatabase(connection(expected))).resolves.toBe(expected);
  });

  test("REFUSES when the live connection is the development database", async () => {
    // The scenario that caused real data loss: configuration says one thing,
    // the actual connection is the dev database.
    let refused = false;
    try {
      await assertTestDatabase(connection("meapi"));
    } catch (error) {
      refused = true;
      expect((error as Error).message).toContain("Refusing a destructive operation");
      expect((error as Error).message).toContain("meapi");
    }
    expect(refused).toBe(true);
  });

  test("refuses when the database cannot be determined", async () => {
    const empty = { $queryRaw: async <T>(): Promise<T> => [] as unknown as T };
    let refused = false;
    try {
      await assertTestDatabase(empty);
    } catch {
      refused = true;
    }
    expect(refused).toBe(true);
  });
});
