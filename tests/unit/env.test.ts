/**
 * Environment validation tests (requirement 8: missing environment variables).
 *
 * The behaviour that matters most here is the last test: a validation failure
 * must never echo the offending VALUE, because the most likely invalid value is
 * a connection string containing a password.
 */
import { describe, expect, test } from "bun:test";
import { EnvValidationError, parseEnv } from "../../src/config/env.ts";

const MINIMAL = {
  DATABASE_URL: "postgresql://user:pass@localhost:5433/meapi",
} as const;

describe("parseEnv", () => {
  test("accepts a minimal environment and applies defaults", () => {
    const env = parseEnv({ ...MINIMAL });
    expect(env.NODE_ENV).toBe("development");
    expect(env.PORT).toBe(3000);
    expect(env.APP_TIMEZONE).toBe("Asia/Kolkata");
    expect(env.RATE_LIMIT_MAX).toBe(120);
    // The scheduler must default OFF: a fresh clone should not start making
    // outbound provider calls on its own.
    expect(env.SYNC_SCHEDULER_ENABLED).toBe(false);
  });

  test("throws when DATABASE_URL is missing", () => {
    expect(() => parseEnv({})).toThrow(EnvValidationError);
  });

  test("names every missing or invalid key in one error", () => {
    try {
      parseEnv({ PORT: "not-a-number", APP_TIMEZONE: "Mars/Olympus_Mons" });
      throw new Error("expected parseEnv to throw");
    } catch (error) {
      expect(error).toBeInstanceOf(EnvValidationError);
      const keys = (error as EnvValidationError).issues.map((issue) => issue.key);
      expect(keys).toContain("DATABASE_URL");
      expect(keys).toContain("PORT");
      expect(keys).toContain("APP_TIMEZONE");
    }
  });

  test("rejects a timezone the platform does not know", () => {
    expect(() => parseEnv({ ...MINIMAL, APP_TIMEZONE: "Not/AZone" })).toThrow(
      EnvValidationError,
    );
  });

  test("accepts real IANA zones", () => {
    for (const tz of ["Asia/Kolkata", "UTC", "America/New_York", "Europe/London"]) {
      expect(parseEnv({ ...MINIMAL, APP_TIMEZONE: tz }).APP_TIMEZONE).toBe(tz);
    }
  });

  test("rejects a non-postgres DATABASE_URL", () => {
    expect(() => parseEnv({ DATABASE_URL: "mysql://localhost/meapi" })).toThrow(
      EnvValidationError,
    );
  });

  test("treats an empty string as absent rather than as a value", () => {
    // `GITHUB_TOKEN=` in a .env file must not count as configured, or the
    // GitHub adapter would try to authenticate with an empty token.
    const env = parseEnv({ ...MINIMAL, GITHUB_TOKEN: "", GITHUB_USERNAME: "   " });
    expect(env.GITHUB_TOKEN).toBeUndefined();
    expect(env.GITHUB_USERNAME).toBeUndefined();
  });

  test("treats .env.example placeholders as absent, not as credentials", () => {
    // Copying .env.example to .env must not make providers look configured;
    // otherwise the scheduler would sync with `ghp_replace_me`.
    const env = parseEnv({
      ...MINIMAL,
      GITHUB_USERNAME: "your-github-login",
      GITHUB_TOKEN: "ghp_replace_me",
      WAKATIME_API_KEY: "waka_replace_me",
      CODEFORCES_HANDLE: "your-cf-handle",
    });
    expect(env.GITHUB_USERNAME).toBeUndefined();
    expect(env.GITHUB_TOKEN).toBeUndefined();
    expect(env.WAKATIME_API_KEY).toBeUndefined();
    expect(env.CODEFORCES_HANDLE).toBeUndefined();
  });

  test("keeps values that merely resemble placeholders but are real", () => {
    const env = parseEnv({ ...MINIMAL, GITHUB_USERNAME: "yourigitdev" });
    expect(env.GITHUB_USERNAME).toBe("yourigitdev");
  });

  test("a placeholder DATABASE_URL still fails loudly rather than vanishing", () => {
    // Exempt from placeholder-stripping: DATABASE_URL is required, so the
    // error must name the key instead of reporting it as missing.
    expect(() => parseEnv({ DATABASE_URL: "your-database-url" })).toThrow(EnvValidationError);
  });

  test("coerces numeric strings", () => {
    const env = parseEnv({ ...MINIMAL, PORT: "8080", RATE_LIMIT_MAX: "5" });
    expect(env.PORT).toBe(8080);
    expect(env.RATE_LIMIT_MAX).toBe(5);
  });

  test("rejects an out-of-range port", () => {
    expect(() => parseEnv({ ...MINIMAL, PORT: "70000" })).toThrow(EnvValidationError);
    expect(() => parseEnv({ ...MINIMAL, PORT: "0" })).toThrow(EnvValidationError);
  });

  test("accepts the documented booleanish forms", () => {
    expect(parseEnv({ ...MINIMAL, SYNC_SCHEDULER_ENABLED: "true" }).SYNC_SCHEDULER_ENABLED).toBe(true);
    expect(parseEnv({ ...MINIMAL, SYNC_SCHEDULER_ENABLED: "1" }).SYNC_SCHEDULER_ENABLED).toBe(true);
    expect(parseEnv({ ...MINIMAL, SYNC_SCHEDULER_ENABLED: "false" }).SYNC_SCHEDULER_ENABLED).toBe(false);
  });

  test("rejects a malformed backfill date", () => {
    expect(() => parseEnv({ ...MINIMAL, SYNC_BACKFILL_START_DATE: "08-12-2026" })).toThrow(
      EnvValidationError,
    );
  });

  test("the error message never contains the offending value", () => {
    // This is the important one. A bad DATABASE_URL is the likeliest config
    // error and the likeliest place for a password to leak into logs or a
    // crash report.
    const secret = "sup3r-s3cret-passw0rd";
    try {
      parseEnv({ DATABASE_URL: `mysql://admin:${secret}@db.internal:3306/app` });
      throw new Error("expected parseEnv to throw");
    } catch (error) {
      expect(error).toBeInstanceOf(EnvValidationError);
      const message = (error as EnvValidationError).message;
      expect(message).not.toContain(secret);
      expect(message).not.toContain("db.internal");
      // It should still be actionable.
      expect(message).toContain("DATABASE_URL");
    }
  });
});
