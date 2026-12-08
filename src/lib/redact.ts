/**
 * Log redaction.
 *
 * Two independent layers, because either alone leaks:
 *   1. Key-based: any property whose name looks secret is masked regardless of
 *      its value.
 *   2. Pattern-based: token-shaped substrings are masked wherever they appear -
 *      including inside error messages and URLs, where they arrive under
 *      innocuous key names like `message` or `url`.
 *
 * Applied to every structured log field and to sync_logs.meta before write.
 */

const SECRET_KEY_PATTERN =
  /(^|[_-])(token|secret|password|passwd|credential|cookie|session|authorization|auth|api[_-]?key|apikey|key[_-]?hash|keyhash|csrf|bearer|private[_-]?key|signature|sig)($|[_-])/i;

/**
 * Splits camelCase into snake_case and lowercases, so `refreshToken`,
 * `refresh_token` and `REFRESH_TOKEN` are all treated identically.
 *
 * Without this the pattern below only matched separator-delimited names, and
 * `refreshToken` - a very common shape - was NOT redacted. Found by the unit
 * test for this function.
 */
function normalizeKey(key: string): string {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .toLowerCase();
}

/** Keys that merely *contain* a sensitive word but are safe and useful. */
const SAFE_KEY_ALLOWLIST = new Set(
  ["key_prefix", "apiKeyId", "tokenScopes", "hasToken", "authScheme"].map(normalizeKey),
);

export const REDACTED = "[REDACTED]";

interface TokenPattern {
  readonly label: string;
  readonly pattern: RegExp;
}

/**
 * Provider credential shapes. Kept specific rather than "any long string" so
 * commit SHAs, cuids and base64 payloads are not mangled into uselessness.
 */
const TOKEN_PATTERNS: readonly TokenPattern[] = [
  // GitHub classic (ghp_/gho_/ghu_/ghs_/ghr_) and fine-grained tokens.
  { label: "github", pattern: /gh[pousr]_[A-Za-z0-9]{16,}/g },
  { label: "github", pattern: /github_pat_[A-Za-z0-9_]{20,}/g },
  // WakaTime API keys are uuid-shaped, usually waka_-prefixed.
  { label: "wakatime", pattern: /waka_[0-9a-fA-F-]{20,}/g },
  // This API's own personal keys.
  { label: "meapi", pattern: /meapi_[A-Za-z0-9_-]{20,}/g },
  // Authorization header values, whatever the scheme.
  { label: "authorization", pattern: /\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{8,}/gi },
  // Credentials embedded in a connection string or URL userinfo.
  { label: "url-userinfo", pattern: /\/\/[^/\s:@]+:[^/\s@]+@/g },
  // LeetCode session cookies.
  { label: "cookie", pattern: /(LEETCODE_SESSION|csrftoken)=[^;\s]+/gi },
];

/** Masks credential-shaped substrings inside an arbitrary string. */
export function redactString(input: string): string {
  let output = input;
  for (const { pattern } of TOKEN_PATTERNS) {
    // Fresh regex each call: these are /g and therefore stateful.
    output = output.replace(new RegExp(pattern.source, pattern.flags), (match) =>
      match.startsWith("//") ? "//[REDACTED]@" : REDACTED,
    );
  }
  return output;
}

export function isSecretKey(key: string): boolean {
  const normalized = normalizeKey(key);
  if (SAFE_KEY_ALLOWLIST.has(normalized)) return false;
  return SECRET_KEY_PATTERN.test(normalized);
}

const MAX_DEPTH = 8;

/**
 * Deep-copies `value` with secrets removed. Never mutates the input, so it is
 * safe to pass a live database row or request object.
 */
export function redact(value: unknown, depth = 0): unknown {
  if (depth > MAX_DEPTH) return "[TRUNCATED: max depth]";

  if (typeof value === "string") return redactString(value);
  if (value === null || typeof value !== "object") return value;

  if (value instanceof Date) return value.toISOString();
  if (value instanceof Error) {
    return {
      name: value.name,
      message: redactString(value.message),
      ...(value.stack !== undefined ? { stack: redactString(value.stack) } : {}),
    };
  }

  if (Array.isArray(value)) return value.map((item) => redact(item, depth + 1));

  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    out[key] = isSecretKey(key) ? REDACTED : redact(item, depth + 1);
  }
  return out;
}
