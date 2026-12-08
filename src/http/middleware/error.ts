/**
 * Terminal error handler.
 *
 * Guarantees for every failure response:
 *   - A consistent envelope: { error: { code, message, details, requestId } }.
 *   - No internals. Stack traces, SQL, driver messages and connection strings
 *     are logged, never serialised. An unexpected error always renders as a
 *     generic 500, because a Prisma or pg error message can contain the
 *     database host, user and query text.
 */
import type { Context } from "hono";
import { ZodError } from "zod";
import { describeUnknownError, isAppError } from "../../lib/errors.ts";
import type { AppDeps, AppEnv } from "../types.ts";

export interface ErrorBody {
  readonly error: {
    readonly code: string;
    readonly message: string;
    readonly details?: ReadonlyArray<{ field?: string; message: string }>;
    readonly requestId: string;
  };
}

export function createErrorHandler(deps: AppDeps) {
  return (error: unknown, c: Context<AppEnv>): Response => {
    const requestId = c.get("requestId") ?? "unknown";
    const logger = c.get("logger") ?? deps.logger;

    if (isAppError(error)) {
      // 5xx AppErrors are our fault; 4xx are the caller's. Log accordingly so
      // client mistakes do not drown real incidents.
      const payload = {
        code: error.code,
        status: error.status,
        internalDetail: error.internalDetail,
      };
      if (error.status >= 500) logger.error(error.message, payload);
      else logger.warn(error.message, payload);

      if (error.retryAfterSeconds !== undefined) {
        c.header("retry-after", String(error.retryAfterSeconds));
      }

      const body: ErrorBody = {
        error: {
          code: error.code,
          message: error.message,
          ...(error.details.length > 0 ? { details: error.details } : {}),
          requestId,
        },
      };
      return c.json(body, error.status as 400);
    }

    if (error instanceof ZodError) {
      const body: ErrorBody = {
        error: {
          code: "VALIDATION_FAILED",
          message: "Request validation failed",
          details: error.issues.map((issue) => ({
            field: issue.path.join("."),
            message: issue.message,
          })),
          requestId,
        },
      };
      return c.json(body, 400);
    }

    // Anything else is unexpected. Log the detail; return nothing specific.
    logger.error("unhandled error", { ...describeUnknownError(error) });
    const body: ErrorBody = {
      error: {
        code: "INTERNAL",
        message: "An unexpected error occurred",
        requestId,
      },
    };
    return c.json(body, 500);
  };
}

export function notFoundHandler(c: Context<AppEnv>): Response {
  const body: ErrorBody = {
    error: {
      code: "NOT_FOUND",
      message: `No route matches ${c.req.method} ${c.req.path}`,
      requestId: c.get("requestId") ?? "unknown",
    },
  };
  return c.json(body, 404);
}
