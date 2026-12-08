/**
 * JSONB provider-metadata sanitisation (requirement 3).
 *
 * Provider-specific extras are worth keeping - they let us answer questions
 * later that we did not anticipate, without a re-sync. But "keep the raw
 * response" is how a database quietly becomes a credential store and a
 * disk-space problem. So every value written to a `provider_metadata` column
 * goes through here first, which:
 *
 *   - DROPS secret-looking keys outright (not masked - masked still means the
 *     shape of a credential is on disk forever).
 *   - masks credential-shaped substrings in surviving strings.
 *   - caps depth, array length, string length and total serialised size, so a
 *     provider cannot hand us an unbounded blob.
 *
 * The caller receives what was dropped so the sync log can record that
 * sanitisation happened, rather than silently discarding data.
 */
import { isSecretKey, redactString } from "./redact.ts";

export interface SanitizeOptions {
  readonly maxDepth?: number;
  readonly maxArrayLength?: number;
  readonly maxStringLength?: number;
  readonly maxBytes?: number;
}

export interface SanitizeResult {
  /** Always a JSON-serialisable object, safe to hand to Prisma as Json. */
  readonly value: Record<string, unknown>;
  /** Paths removed because the key looked secret. */
  readonly droppedKeys: readonly string[];
  /** True when any cap trimmed content. */
  readonly truncated: boolean;
}

const DEFAULTS = {
  maxDepth: 4,
  maxArrayLength: 50,
  maxStringLength: 512,
  // 8 KiB per row. Generous for metadata, far too small to hold a raw payload.
  maxBytes: 8 * 1024,
} as const;

export function sanitizeMetadata(
  input: unknown,
  options: SanitizeOptions = {},
): SanitizeResult {
  const limits = { ...DEFAULTS, ...options };
  const droppedKeys: string[] = [];
  let truncated = false;

  function walk(value: unknown, depth: number, path: string): unknown {
    if (depth > limits.maxDepth) {
      truncated = true;
      return undefined;
    }

    if (value === null) return null;

    if (typeof value === "string") {
      const masked = redactString(value);
      if (masked.length > limits.maxStringLength) {
        truncated = true;
        return `${masked.slice(0, limits.maxStringLength)}...[truncated]`;
      }
      return masked;
    }

    if (typeof value === "number") return Number.isFinite(value) ? value : null;
    if (typeof value === "boolean") return value;
    if (typeof value === "bigint") return value.toString();
    if (value instanceof Date) return value.toISOString();

    // Functions, symbols and undefined have no JSON representation.
    if (typeof value !== "object") return undefined;

    if (Array.isArray(value)) {
      const slice = value.slice(0, limits.maxArrayLength);
      if (slice.length < value.length) truncated = true;
      const mapped = slice
        .map((item, index) => walk(item, depth + 1, `${path}[${index}]`))
        .filter((item) => item !== undefined);
      return mapped;
    }

    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      const childPath = path === "" ? key : `${path}.${key}`;
      if (isSecretKey(key)) {
        droppedKeys.push(childPath);
        continue;
      }
      const walked = walk(item, depth + 1, childPath);
      if (walked !== undefined) out[key] = walked;
    }
    return out;
  }

  const walked = walk(input, 0, "");
  let value: Record<string, unknown>;
  if (walked !== null && typeof walked === "object" && !Array.isArray(walked)) {
    value = walked as Record<string, unknown>;
  } else if (walked === undefined || walked === null) {
    // No metadata at all. An empty object, not {value: null} - storing an
    // explicit null would make "absent" and "null-valued" indistinguishable.
    value = {};
  } else {
    // Arrays and scalars are wrapped so the column is always an object, which
    // keeps JSONB queries uniform.
    value = { value: walked };
  }

  // Final size gate. Trimming keys is cruder than trimming leaves, but it is
  // predictable and guarantees the row fits.
  if (byteLength(value) > limits.maxBytes) {
    truncated = true;
    const trimmed: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      const candidate = { ...trimmed, [key]: item };
      if (byteLength(candidate) > limits.maxBytes) break;
      trimmed[key] = item;
    }
    trimmed["_truncated"] = true;
    value = trimmed;
  }

  return { value, droppedKeys, truncated };
}

function byteLength(value: unknown): number {
  try {
    return new TextEncoder().encode(JSON.stringify(value) ?? "").length;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}
