/**
 * API key authentication - private by default.
 *
 * Order of checks matters for what an attacker learns:
 *   - A malformed, unknown, mismatched, revoked or expired key all return the
 *     same 401 with the same message. The specific reason goes to the log only.
 *     Distinguishing "unknown key" from "revoked key" in the response would
 *     confirm which keys once existed.
 *   - A valid key missing a scope returns 403, which is a genuinely different
 *     situation: the caller is authenticated, just not entitled.
 */
import type { MiddlewareHandler } from "hono";
import { isPublicEndpoint } from "../../config/public-endpoints.ts";
import {
  extractKeyPrefix,
  hasScope,
  parseAuthorizationHeader,
  verifyApiKey,
} from "../../lib/api-keys.ts";
import { errors } from "../../lib/errors.ts";
import type { AppDeps, AppEnv } from "../types.ts";

export function authenticate(deps: AppDeps): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    c.set("apiKey", null);

    if (isPublicEndpoint(c.req.method, c.req.path)) {
      await next();
      return;
    }

    const presented = parseAuthorizationHeader(c.req.header("authorization"));
    if (presented === null) {
      throw errors.unauthorized(
        "Provide an API key as 'Authorization: Bearer <key>'.",
      );
    }

    const keyPrefix = extractKeyPrefix(presented);
    if (keyPrefix === null) {
      deps.logger.warn("auth rejected", { reason: "MALFORMED" });
      throw errors.unauthorized();
    }

    const stored = await deps.prisma.apiKey.findUnique({
      where: { keyPrefix },
      select: {
        id: true,
        name: true,
        keyPrefix: true,
        keyHash: true,
        scopes: true,
        revokedAt: true,
        expiresAt: true,
      },
    });

    const now = deps.now?.() ?? new Date();
    const verification = verifyApiKey(
      presented,
      stored === null
        ? null
        : {
            keyHash: stored.keyHash,
            scopes: stored.scopes,
            revokedAt: stored.revokedAt,
            expiresAt: stored.expiresAt,
          },
      now,
    );

    if (!verification.ok) {
      // keyPrefix is safe to log: it is a lookup handle, not the secret.
      deps.logger.warn("auth rejected", {
        reason: verification.reason,
        keyPrefix,
      });
      throw errors.unauthorized();
    }

    // `stored` is non-null whenever verification succeeded.
    if (stored === null) throw errors.unauthorized();

    c.set("apiKey", {
      id: stored.id,
      name: stored.name,
      keyPrefix: stored.keyPrefix,
      scopes: stored.scopes,
    });

    // Best-effort usage stamp. A failure here must not fail the request, and
    // it is intentionally not awaited inside a transaction.
    void deps.prisma.apiKey
      .update({ where: { id: stored.id }, data: { lastUsedAt: now } })
      .catch((error: unknown) => {
        deps.logger.debug("could not record api key usage", { error });
      });

    await next();
  };
}

/**
 * Guard for UNIFIED endpoints, which have no single provider scope.
 *
 * A cross-provider endpoint serves exactly the providers the key is entitled
 * to, so the gate is "at least one provider scope" and the narrowing happens
 * inside the query layer (see analytics/visibility.ts). A key with no provider
 * scope has nothing to aggregate and gets 403 rather than an empty 200, which
 * would be indistinguishable from "you have no activity".
 */
export function requireAnyProviderScope(): MiddlewareHandler<AppEnv> {
  const anyOf = ["read:github", "read:codeforces", "read:leetcode", "read:wakatime"];
  return async (c, next) => {
    const apiKey = c.get("apiKey");
    if (apiKey === null) throw errors.unauthorized();
    if (!anyOf.some((scope) => hasScope(apiKey.scopes, scope))) {
      throw errors.forbidden(
        `Unified analytics need at least one provider read scope: ${anyOf.join(", ")}. ` +
          `The response then covers exactly the providers this key may read.`,
      );
    }
    await next();
  };
}

/** Route-level scope guard. Use on routes that need more than a valid key. */
export function requireScope(scope: string): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const apiKey = c.get("apiKey");
    // Public routes never reach here with a key; guard explicitly rather than
    // treating "no key" as permitted.
    if (apiKey === null) throw errors.unauthorized();
    if (!hasScope(apiKey.scopes, scope)) {
      throw errors.forbidden(`This API key lacks the '${scope}' scope.`);
    }
    await next();
  };
}
