/**
 * Log redaction tests.
 *
 * Covers both layers: secret-looking KEYS, and credential-shaped SUBSTRINGS
 * that arrive under innocent keys like `message` or `url`. The second layer is
 * the one that catches real leaks, since nobody logs `{token: ...}` on purpose -
 * they log an error whose text happens to contain a token.
 */
import { describe, expect, test } from "bun:test";
import { isSecretKey, REDACTED, redact, redactString } from "../../src/lib/redact.ts";

describe("isSecretKey", () => {
  test("flags credential-ish names", () => {
    for (const key of [
      "token",
      "access_token",
      "refreshToken",
      "api_key",
      "apiKey",
      "password",
      "authorization",
      "cookie",
      "keyHash",
      "csrf_token",
      "GITHUB_TOKEN",
    ]) {
      expect(isSecretKey(key)).toBe(true);
    }
  });

  test("leaves safe lookalikes alone", () => {
    // keyPrefix is a deliberate non-secret: it is how a key row is found.
    for (const key of ["keyPrefix", "key_prefix", "apiKeyId", "hasToken"]) {
      expect(isSecretKey(key)).toBe(false);
    }
  });

  test("does not flag ordinary fields", () => {
    for (const key of ["commitCount", "provider", "localDate", "message"]) {
      expect(isSecretKey(key)).toBe(false);
    }
  });
});

describe("redactString", () => {
  test("masks GitHub classic and fine-grained tokens", () => {
    expect(redactString("using ghp_abcdefghij1234567890ABCDEF now")).toContain(REDACTED);
    expect(redactString("using ghp_abcdefghij1234567890ABCDEF now")).not.toContain("ghp_abc");
    const pat = "github_pat_11ABCDEFG0abcdefghijkl_mnopqrstuvwx";
    expect(redactString(`token=${pat}`)).not.toContain(pat);
  });

  test("masks our own API keys", () => {
    const key = "meapi_Zm9vYmFyYmF6cXV1eC1zZWNyZXQtdmFsdWUtaGVyZQ";
    expect(redactString(`Bearer ${key}`)).not.toContain(key);
  });

  test("masks Authorization header values regardless of scheme", () => {
    expect(redactString("Authorization: Bearer abcdef1234567890")).not.toContain(
      "abcdef1234567890",
    );
    expect(redactString("Authorization: Basic d2FrYTpzZWNyZXQ=")).not.toContain(
      "d2FrYTpzZWNyZXQ=",
    );
  });

  test("masks credentials embedded in a connection string", () => {
    const masked = redactString("postgresql://meapi:hunter2@localhost:5433/meapi");
    expect(masked).not.toContain("hunter2");
    // The non-secret part stays useful for debugging.
    expect(masked).toContain("localhost:5433/meapi");
  });

  test("masks LeetCode session cookies", () => {
    const masked = redactString("Cookie: LEETCODE_SESSION=eyJhbGciOi.payload; csrftoken=abc123");
    expect(masked).not.toContain("eyJhbGciOi.payload");
    expect(masked).not.toContain("abc123");
  });

  test("leaves innocuous text intact", () => {
    const text = "synced 42 commits for repo owner/name in 1.2s";
    expect(redactString(text)).toBe(text);
  });

  test("does not mangle a commit SHA", () => {
    // Guarded deliberately: an over-broad "long hex string" rule would destroy
    // the most useful identifier in a GitHub log line.
    const sha = "9f8e7d6c5b4a39281706f5e4d3c2b1a098765432";
    expect(redactString(`commit ${sha}`)).toContain(sha);
  });
});

describe("redact", () => {
  test("masks secret keys at any depth", () => {
    const input = {
      provider: "GITHUB",
      config: { nested: { apiKey: "real-secret-value", retries: 3 } },
    };
    const output = redact(input) as {
      provider: string;
      config: { nested: { apiKey: string; retries: number } };
    };
    expect(output.config.nested.apiKey).toBe(REDACTED);
    expect(output.config.nested.retries).toBe(3);
    expect(output.provider).toBe("GITHUB");
  });

  test("walks into arrays", () => {
    const output = redact([{ token: "abc" }, { safe: "yes" }]) as Array<Record<string, unknown>>;
    expect(output[0]?.["token"]).toBe(REDACTED);
    expect(output[1]?.["safe"]).toBe("yes");
  });

  test("does not mutate the input", () => {
    const input = { token: "original" };
    redact(input);
    expect(input.token).toBe("original");
  });

  test("scrubs tokens inside error messages and stacks", () => {
    const error = new Error("request failed with ghp_abcdefghij1234567890ABCDEF");
    const output = redact(error) as { message: string };
    expect(output.message).not.toContain("ghp_abc");
  });

  test("serialises dates rather than dropping them", () => {
    const output = redact({ when: new Date("2026-12-08T00:00:00Z") }) as { when: string };
    expect(output.when).toBe("2026-12-08T00:00:00.000Z");
  });

  test("terminates on a cyclic structure instead of overflowing", () => {
    const cyclic: Record<string, unknown> = { name: "loop" };
    cyclic["self"] = cyclic;
    // Depth-capped rather than cycle-detected; either way it must return.
    expect(() => redact(cyclic)).not.toThrow();
  });
});
