/**
 * Request id + access logging.
 *
 * The request id is echoed in the `x-request-id` response header and included
 * in the error envelope, so a user-reported failure can be found in the logs
 * without guessing timestamps.
 */
import type { MiddlewareHandler } from "hono";
import type { AppDeps, AppEnv } from "../types.ts";

export function requestId(): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    // Honour an inbound id so a proxy or client can correlate, but cap the
    // length: this value ends up in logs and headers.
    const inbound = c.req.header("x-request-id");
    const id =
      inbound !== undefined && inbound.length > 0 && inbound.length <= 128
        ? inbound
        : crypto.randomUUID();
    c.set("requestId", id);
    c.header("x-request-id", id);
    await next();
  };
}

export function accessLog(deps: AppDeps): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const startedAt = performance.now();
    const logger = deps.logger.child({ requestId: c.get("requestId") });
    c.set("logger", logger);

    await next();

    const durationMs = Math.round(performance.now() - startedAt);
    const apiKey = c.get("apiKey");
    // The query string is logged, not the Authorization header, and redact()
    // still scrubs any credential someone passed as a query parameter.
    logger.info("request", {
      method: c.req.method,
      path: c.req.path,
      query: c.req.url.includes("?") ? c.req.url.slice(c.req.url.indexOf("?") + 1) : undefined,
      status: c.res.status,
      durationMs,
      apiKeyId: apiKey?.id ?? null,
    });
  };
}
