/**
 * Public endpoint allowlist.
 *
 * Default-deny: the auth middleware requires a key for every route unless that
 * exact method+path appears here. A new route is therefore private until
 * somebody adds it to this list on purpose, which is the opposite of the usual
 * failure mode where a route ships public because nobody remembered to guard
 * it.
 *
 * Entries are exact paths or a single trailing `/*` prefix. No regexes: a
 * mis-anchored pattern is an easy way to expose more than intended.
 */

export interface PublicEndpoint {
  readonly method: "GET" | "HEAD";
  readonly path: string;
  /** Why this is safe to expose, recorded at the point of decision. */
  readonly justification: string;
}

export const PUBLIC_ENDPOINTS: readonly PublicEndpoint[] = [
  {
    method: "GET",
    path: "/api/v1/health",
    justification:
      "Liveness only. Reports up/down and latency, never configuration, " +
      "connection strings, provider names or counts.",
  },
  {
    method: "GET",
    path: "/openapi.json",
    justification: "API shape is not sensitive and the docs UI must fetch it unauthenticated.",
  },
  {
    method: "GET",
    path: "/docs",
    justification: "Interactive documentation UI; contains no personal data.",
  },
] as const;

export function isPublicEndpoint(method: string, path: string): boolean {
  const normalizedPath = normalizePath(path);
  return PUBLIC_ENDPOINTS.some((entry) => {
    if (entry.method !== method.toUpperCase()) return false;
    if (entry.path.endsWith("/*")) {
      const prefix = entry.path.slice(0, -2);
      return normalizedPath === prefix || normalizedPath.startsWith(`${prefix}/`);
    }
    return entry.path === normalizedPath;
  });
}

/** Strips a trailing slash so `/docs/` and `/docs` cannot diverge in policy. */
function normalizePath(path: string): string {
  const withoutQuery = path.split("?")[0] ?? path;
  if (withoutQuery.length > 1 && withoutQuery.endsWith("/")) {
    return withoutQuery.slice(0, -1);
  }
  return withoutQuery;
}
