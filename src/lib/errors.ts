/**
 * Error taxonomy.
 *
 * Every failure the API can return is one of these codes, so clients can branch
 * on a stable string instead of parsing prose. `message` is safe to show a
 * caller; anything sensitive belongs in `internalDetail`, which is logged and
 * never serialised.
 */

export type ErrorCode =
  | "VALIDATION_FAILED"
  | "UNAUTHORIZED"
  | "FORBIDDEN"
  | "NOT_FOUND"
  | "CONFLICT"
  | "RATE_LIMITED"
  | "PROVIDER_UNAVAILABLE"
  | "DATABASE_UNAVAILABLE"
  | "NOT_IMPLEMENTED"
  | "INTERNAL";

const STATUS_BY_CODE: Record<ErrorCode, number> = {
  VALIDATION_FAILED: 400,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  RATE_LIMITED: 429,
  PROVIDER_UNAVAILABLE: 503,
  DATABASE_UNAVAILABLE: 503,
  NOT_IMPLEMENTED: 501,
  INTERNAL: 500,
};

export interface ErrorDetail {
  readonly field?: string;
  readonly message: string;
}

export class AppError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  readonly details: ReadonlyArray<ErrorDetail>;
  /** Logged, never returned to the caller. */
  readonly internalDetail?: unknown;
  /** Populated for RATE_LIMITED so the handler can set Retry-After. */
  readonly retryAfterSeconds?: number;

  constructor(
    code: ErrorCode,
    message: string,
    options: {
      details?: ReadonlyArray<ErrorDetail>;
      internalDetail?: unknown;
      retryAfterSeconds?: number;
      cause?: unknown;
    } = {},
  ) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "AppError";
    this.code = code;
    this.status = STATUS_BY_CODE[code];
    this.details = options.details ?? [];
    if (options.internalDetail !== undefined) {
      this.internalDetail = options.internalDetail;
    }
    if (options.retryAfterSeconds !== undefined) {
      this.retryAfterSeconds = options.retryAfterSeconds;
    }
  }
}

export const errors = {
  validation: (details: ReadonlyArray<ErrorDetail>, message = "Request validation failed") =>
    new AppError("VALIDATION_FAILED", message, { details }),

  unauthorized: (message = "A valid API key is required") =>
    new AppError("UNAUTHORIZED", message),

  forbidden: (message = "This API key lacks the required scope") =>
    new AppError("FORBIDDEN", message),

  /** A malformed request that is not a schema violation: a bad cursor, an
   * inverted or oversized date range. Same 400 as a validation failure, but
   * the message carries the explanation rather than a field list. */
  badRequest: (message: string) => new AppError("VALIDATION_FAILED", message),

  notFound: (what = "Resource") => new AppError("NOT_FOUND", `${what} not found`),

  conflict: (message: string) => new AppError("CONFLICT", message),

  rateLimited: (retryAfterSeconds: number) =>
    new AppError("RATE_LIMITED", "Rate limit exceeded", { retryAfterSeconds }),

  databaseUnavailable: (internalDetail?: unknown) =>
    new AppError("DATABASE_UNAVAILABLE", "The database is not reachable", {
      internalDetail,
    }),

  notImplemented: (what: string) =>
    new AppError("NOT_IMPLEMENTED", `${what} is not implemented yet`),

  internal: (internalDetail?: unknown) =>
    new AppError("INTERNAL", "An unexpected error occurred", { internalDetail }),
} as const;

export function isAppError(value: unknown): value is AppError {
  return value instanceof AppError;
}

/**
 * Narrows an unknown thrown value to something loggable without assuming it is
 * an Error - plenty of libraries throw strings or plain objects.
 */
export function describeUnknownError(value: unknown): {
  message: string;
  stack?: string;
} {
  if (value instanceof Error) {
    return value.stack !== undefined
      ? { message: value.message, stack: value.stack }
      : { message: value.message };
  }
  if (typeof value === "string") return { message: value };
  try {
    return { message: JSON.stringify(value) ?? "Unknown error" };
  } catch {
    return { message: "Unserialisable error value" };
  }
}
