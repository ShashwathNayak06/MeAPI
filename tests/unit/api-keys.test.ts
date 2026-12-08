/**
 * API key tests (requirement 8: invalid API keys).
 */
import { describe, expect, test } from "bun:test";
import {
  extractKeyPrefix,
  generateApiKey,
  hasScope,
  hashApiKey,
  hashesMatch,
  KEY_NAMESPACE,
  KEY_PREFIX_LENGTH,
  parseAuthorizationHeader,
  verifyApiKey,
} from "../../src/lib/api-keys.ts";

describe("generateApiKey", () => {
  test("produces a namespaced, high-entropy key", () => {
    const generated = generateApiKey();
    expect(generated.key.startsWith(KEY_NAMESPACE)).toBe(true);
    // 32 random bytes as base64url is 43 characters.
    expect(generated.key.length).toBe(KEY_NAMESPACE.length + 43);
    expect(generated.keyPrefix.length).toBe(KEY_PREFIX_LENGTH);
    expect(generated.keyHash).toMatch(/^[0-9a-f]{64}$/);
  });

  test("never returns the raw key in the stored fields", () => {
    const generated = generateApiKey();
    expect(generated.keyHash).not.toContain(generated.key);
    expect(generated.key).not.toContain(generated.keyHash);
  });

  test("is unique across many generations", () => {
    const keys = new Set(Array.from({ length: 500 }, () => generateApiKey().key));
    expect(keys.size).toBe(500);
  });

  test("the prefix is derivable from the key, so lookup works", () => {
    const generated = generateApiKey();
    expect(extractKeyPrefix(generated.key)).toBe(generated.keyPrefix);
  });
});

describe("extractKeyPrefix", () => {
  test("rejects keys outside our namespace", () => {
    expect(extractKeyPrefix("sk_live_abcdefghijklmnop")).toBeNull();
    expect(extractKeyPrefix("")).toBeNull();
  });

  test("rejects a too-short body", () => {
    expect(extractKeyPrefix(`${KEY_NAMESPACE}abc`)).toBeNull();
  });

  test("rejects characters outside base64url", () => {
    expect(extractKeyPrefix(`${KEY_NAMESPACE}abc$%^&*()!@#`)).toBeNull();
  });
});

describe("parseAuthorizationHeader", () => {
  test("extracts a bearer token case-insensitively", () => {
    expect(parseAuthorizationHeader("Bearer abc123")).toBe("abc123");
    expect(parseAuthorizationHeader("bearer abc123")).toBe("abc123");
    expect(parseAuthorizationHeader("  Bearer   abc123  ")).toBe("abc123");
  });

  test("returns null for absent or non-bearer schemes", () => {
    expect(parseAuthorizationHeader(undefined)).toBeNull();
    expect(parseAuthorizationHeader(null)).toBeNull();
    expect(parseAuthorizationHeader("")).toBeNull();
    expect(parseAuthorizationHeader("Basic dXNlcjpwYXNz")).toBeNull();
    expect(parseAuthorizationHeader("Bearer")).toBeNull();
  });
});

describe("hashesMatch", () => {
  test("matches identical digests", () => {
    const hash = hashApiKey("meapi_whatever");
    expect(hashesMatch(hash, hash)).toBe(true);
  });

  test("rejects different digests and mismatched lengths", () => {
    expect(hashesMatch(hashApiKey("a"), hashApiKey("b"))).toBe(false);
    // Must return false rather than throwing, since timingSafeEqual throws on
    // a length mismatch and that would itself be an observable signal.
    expect(hashesMatch("abcd", "abcdef")).toBe(false);
    expect(hashesMatch("", "")).toBe(true);
  });
});

describe("verifyApiKey", () => {
  const now = new Date("2026-12-08T12:00:00Z");

  function storedFor(key: string, overrides: Partial<{ revokedAt: Date | null; expiresAt: Date | null }> = {}) {
    return {
      keyHash: hashApiKey(key),
      scopes: ["read:all"],
      revokedAt: overrides.revokedAt ?? null,
      expiresAt: overrides.expiresAt ?? null,
    };
  }

  test("accepts a valid key", () => {
    const { key } = generateApiKey();
    expect(verifyApiKey(key, storedFor(key), now)).toEqual({ ok: true });
  });

  test("rejects a malformed key", () => {
    expect(verifyApiKey("garbage", storedFor("garbage"), now)).toEqual({
      ok: false,
      reason: "MALFORMED",
    });
  });

  test("rejects an unknown key", () => {
    const { key } = generateApiKey();
    expect(verifyApiKey(key, null, now)).toEqual({ ok: false, reason: "UNKNOWN" });
  });

  test("rejects a key whose hash does not match the stored row", () => {
    // The attack this blocks: guessing a valid prefix to locate a row, then
    // presenting a different secret.
    const real = generateApiKey();
    const other = generateApiKey();
    const stored = { ...storedFor(other.key) };
    expect(verifyApiKey(real.key, stored, now)).toEqual({ ok: false, reason: "MISMATCH" });
  });

  test("rejects a revoked key", () => {
    const { key } = generateApiKey();
    const stored = storedFor(key, { revokedAt: new Date("2026-12-01T00:00:00Z") });
    expect(verifyApiKey(key, stored, now)).toEqual({ ok: false, reason: "REVOKED" });
  });

  test("rejects an expired key, and accepts one expiring later", () => {
    const { key } = generateApiKey();
    expect(
      verifyApiKey(key, storedFor(key, { expiresAt: new Date("2026-12-07T00:00:00Z") }), now),
    ).toEqual({ ok: false, reason: "EXPIRED" });
    expect(
      verifyApiKey(key, storedFor(key, { expiresAt: new Date("2027-01-01T00:00:00Z") }), now),
    ).toEqual({ ok: true });
  });

  test("treats expiry as exclusive at the exact boundary", () => {
    const { key } = generateApiKey();
    expect(verifyApiKey(key, storedFor(key, { expiresAt: now }), now)).toEqual({
      ok: false,
      reason: "EXPIRED",
    });
  });
});

describe("hasScope", () => {
  test("grants an exact match", () => {
    expect(hasScope(["read:profile"], "read:profile")).toBe(true);
  });

  test("read:all covers any read scope but not a write", () => {
    expect(hasScope(["read:all"], "read:github")).toBe(true);
    expect(hasScope(["read:all"], "write:sync")).toBe(false);
  });

  test("admin:* covers everything", () => {
    expect(hasScope(["admin:*"], "write:sync")).toBe(true);
  });

  test("denies by default", () => {
    expect(hasScope([], "read:profile")).toBe(false);
    expect(hasScope(["read:github"], "read:profile")).toBe(false);
  });
});
