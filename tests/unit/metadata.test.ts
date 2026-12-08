/**
 * JSONB sanitisation tests (requirement 3).
 */
import { describe, expect, test } from "bun:test";
import { sanitizeMetadata } from "../../src/lib/metadata.ts";

describe("sanitizeMetadata", () => {
  test("keeps useful provider extras", () => {
    const result = sanitizeMetadata({
      testset: "TESTS",
      points: 2750,
      participantType: "CONTESTANT",
      verdictRaw: "OK",
    });
    expect(result.value).toEqual({
      testset: "TESTS",
      points: 2750,
      participantType: "CONTESTANT",
      verdictRaw: "OK",
    });
    expect(result.truncated).toBe(false);
    expect(result.droppedKeys).toEqual([]);
  });

  test("DROPS credential keys rather than masking them", () => {
    // Masking would still record that a credential existed, and in what shape.
    const result = sanitizeMetadata({
      repo: "owner/name",
      access_token: "ghp_abcdefghij1234567890ABCDEF",
      authorization: "Bearer xyz",
    });
    expect(Object.hasOwn(result.value, "access_token")).toBe(false);
    expect(Object.hasOwn(result.value, "authorization")).toBe(false);
    expect(result.value["repo"]).toBe("owner/name");
    expect(result.droppedKeys).toContain("access_token");
    expect(result.droppedKeys).toContain("authorization");
  });

  test("drops nested credential keys and reports their path", () => {
    const result = sanitizeMetadata({ outer: { inner: { api_key: "secret" }, keep: 1 } });
    expect(result.droppedKeys).toContain("outer.inner.api_key");
    const outer = result.value["outer"] as { inner: object; keep: number };
    expect(outer.keep).toBe(1);
    expect(Object.hasOwn(outer.inner, "api_key")).toBe(false);
  });

  test("masks token-shaped values surviving under innocent keys", () => {
    const result = sanitizeMetadata({ note: "cloned with ghp_abcdefghij1234567890ABCDEF" });
    expect(result.value["note"]).not.toContain("ghp_abc");
  });

  test("caps depth", () => {
    const deep = { a: { b: { c: { d: { e: { f: "too deep" } } } } } };
    const result = sanitizeMetadata(deep, { maxDepth: 3 });
    expect(result.truncated).toBe(true);
  });

  test("caps array length", () => {
    const result = sanitizeMetadata(
      { tags: Array.from({ length: 200 }, (_, i) => `t${i}`) },
      { maxArrayLength: 10 },
    );
    expect((result.value["tags"] as string[]).length).toBe(10);
    expect(result.truncated).toBe(true);
  });

  test("caps string length", () => {
    const result = sanitizeMetadata({ body: "x".repeat(5_000) }, { maxStringLength: 100 });
    expect((result.value["body"] as string).length).toBeLessThan(200);
    expect(result.truncated).toBe(true);
  });

  test("enforces a total byte budget so a provider cannot hand us a blob", () => {
    const big: Record<string, string> = {};
    for (let i = 0; i < 500; i += 1) big[`field${i}`] = "y".repeat(200);
    const result = sanitizeMetadata(big, { maxBytes: 2_048 });
    expect(result.truncated).toBe(true);
    expect(new TextEncoder().encode(JSON.stringify(result.value)).length).toBeLessThanOrEqual(
      2_048 + 64,
    );
    expect(result.value["_truncated"]).toBe(true);
  });

  test("always returns an object so JSONB queries stay uniform", () => {
    expect(sanitizeMetadata(null).value).toEqual({});
    expect(sanitizeMetadata(undefined).value).toEqual({});
    expect(sanitizeMetadata("a string").value).toEqual({ value: "a string" });
    expect(sanitizeMetadata([1, 2]).value).toEqual({ value: [1, 2] });
  });

  test("normalises values JSON cannot represent", () => {
    const result = sanitizeMetadata({
      big: 10n,
      when: new Date("2026-12-08T00:00:00Z"),
      nope: Number.NaN,
      fn: () => "ignored",
    });
    expect(result.value["big"]).toBe("10");
    expect(result.value["when"]).toBe("2026-12-08T00:00:00.000Z");
    expect(result.value["nope"]).toBeNull();
    expect(Object.hasOwn(result.value, "fn")).toBe(false);
  });

  test("output is always JSON-serialisable", () => {
    const result = sanitizeMetadata({ a: 1, b: [{ c: "d" }], e: null });
    expect(() => JSON.stringify(result.value)).not.toThrow();
  });
});
