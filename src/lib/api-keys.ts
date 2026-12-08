/**
 * Personal API key minting and verification (decision D10).
 *
 * Format: `meapi_<43 chars of base64url>` carrying 256 bits of CSPRNG entropy.
 *
 * Storage: a non-secret `keyPrefix` (indexed, for O(1) lookup) plus the
 * SHA-256 `keyHash` of the whole key. A password KDF such as bcrypt is
 * deliberately NOT used:
 *   - It exists to slow brute force against low-entropy human passwords. A
 *     256-bit random key is not brute-forceable regardless of hash speed.
 *   - A salted KDF cannot be looked up by value, so every request would mean
 *     scanning the key table and running a slow verify per row.
 * The prefix locates the row; the hash authenticates it; the comparison is
 * constant-time.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

export const KEY_NAMESPACE = "meapi_";
/** Length of the stored lookup handle, in characters of the secret body. */
export const KEY_PREFIX_LENGTH = 10;
const SECRET_BYTES = 32;

export interface GeneratedApiKey {
  /** Shown to the user exactly once. Never stored, never logged. */
  readonly key: string;
  readonly keyPrefix: string;
  readonly keyHash: string;
}

function base64url(buffer: Buffer): string {
  return buffer.toString("base64url");
}

export function generateApiKey(): GeneratedApiKey {
  const body = base64url(randomBytes(SECRET_BYTES));
  const key = `${KEY_NAMESPACE}${body}`;
  return {
    key,
    keyPrefix: body.slice(0, KEY_PREFIX_LENGTH),
    keyHash: hashApiKey(key),
  };
}

export function hashApiKey(key: string): string {
  return createHash("sha256").update(key, "utf8").digest("hex");
}

/**
 * Extracts the lookup prefix from a presented key, or null when the key is
 * malformed. Returning null rather than throwing keeps the auth middleware
 * free of try/catch around untrusted input.
 */
export function extractKeyPrefix(presented: string): string | null {
  if (!presented.startsWith(KEY_NAMESPACE)) return null;
  const body = presented.slice(KEY_NAMESPACE.length);
  if (body.length < KEY_PREFIX_LENGTH) return null;
  if (!/^[A-Za-z0-9_-]+$/.test(body)) return null;
  return body.slice(0, KEY_PREFIX_LENGTH);
}

/** Constant-time comparison of two hex digests of equal expected length. */
export function hashesMatch(a: string, b: string): boolean {
  // timingSafeEqual throws on length mismatch, which would itself leak length.
  if (a.length !== b.length) return false;
  try {
    return timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));
  } catch {
    return false;
  }
}

/** Parses an `Authorization` header into a bare key, or null. */
export function parseAuthorizationHeader(header: string | undefined | null): string | null {
  if (!header) return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  if (!match?.[1]) return null;
  return match[1].trim();
}

export interface StoredKeyState {
  readonly keyHash: string;
  readonly scopes: readonly string[];
  readonly revokedAt: Date | null;
  readonly expiresAt: Date | null;
}

export type KeyRejectionReason = "MALFORMED" | "UNKNOWN" | "MISMATCH" | "REVOKED" | "EXPIRED";

export type KeyVerification =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: KeyRejectionReason };

/**
 * Pure verification of a presented key against a stored record. Separated from
 * the database lookup so every rejection path is unit-testable.
 */
export function verifyApiKey(
  presented: string,
  stored: StoredKeyState | null,
  now: Date = new Date(),
): KeyVerification {
  if (extractKeyPrefix(presented) === null) return { ok: false, reason: "MALFORMED" };
  if (stored === null) return { ok: false, reason: "UNKNOWN" };
  if (!hashesMatch(hashApiKey(presented), stored.keyHash)) {
    return { ok: false, reason: "MISMATCH" };
  }
  if (stored.revokedAt !== null) return { ok: false, reason: "REVOKED" };
  if (stored.expiresAt !== null && stored.expiresAt.getTime() <= now.getTime()) {
    return { ok: false, reason: "EXPIRED" };
  }
  return { ok: true };
}

/**
 * Scope check. `read:all` is a superuser read scope; `admin:*` grants
 * everything. Absence of the required scope is a 403, not a 401 - the key is
 * valid, it just may not do this.
 */
export function hasScope(scopes: readonly string[], required: string): boolean {
  if (scopes.includes("admin:*")) return true;
  if (scopes.includes(required)) return true;
  if (required.startsWith("read:") && scopes.includes("read:all")) return true;
  return false;
}
