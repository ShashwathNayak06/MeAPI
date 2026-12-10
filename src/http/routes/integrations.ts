/**
 * GET /api/v1/integrations - what this deployment can actually do.
 *
 * Reports, per provider: whether credentials are present, whether an adapter is
 * registered, how fresh the data is, how much history is held, and which
 * stretches are known missing. In Phase 2 no adapter is registered yet, so this
 * honestly reports zero capabilities rather than advertising endpoints that
 * cannot answer (requirement 4).
 */
import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { describeFreshness } from "../../lib/freshness.ts";
import { resolveEnablement } from "../../lib/integration-state.ts";
import { dbDateToLocalDate } from "../../lib/time.ts";
import { capabilitiesFor } from "../../providers/registry.ts";
import type { ProviderKey } from "../../providers/types.ts";
import { requireScope } from "../middleware/auth.ts";
import { buildMeta } from "../meta.ts";
import { parseLimitations } from "../provider-freshness.ts";
import { envelope, ErrorSchema, IntegrationSchema } from "../schemas/common.ts";
import type { AppDeps, AppEnv } from "../types.ts";

/** First occurrence of each limitation code wins; order is preserved. */
function dedupeLimitations(
  entries: ReadonlyArray<{ code: string; detail: string }>,
): Array<{ code: string; detail: string }> {
  const seen = new Set<string>();
  const out: Array<{ code: string; detail: string }> = [];
  for (const entry of entries) {
    if (seen.has(entry.code)) continue;
    seen.add(entry.code);
    out.push(entry);
  }
  return out;
}


const ALL_PROVIDERS: readonly ProviderKey[] = [
  "GITHUB",
  "LEETCODE",
  "CODEFORCES",
  "WAKATIME",
];

/** Which env vars make a provider usable. Presence only - never the values. */
const REQUIRED_ENV: Record<ProviderKey, readonly string[]> = {
  GITHUB: ["GITHUB_USERNAME", "GITHUB_TOKEN"],
  LEETCODE: ["LEETCODE_USERNAME"],
  CODEFORCES: ["CODEFORCES_HANDLE"],
  WAKATIME: ["WAKATIME_OAUTH_TOKEN"],
};

const integrationsRoute = createRoute({
  method: "get",
  path: "/integrations",
  tags: ["System"],
  summary: "Provider configuration, freshness and historical coverage",
  security: [{ bearerAuth: [] }],
  middleware: [requireScope("read:system")] as const,
  responses: {
    200: {
      content: {
        "application/json": { schema: envelope(z.array(IntegrationSchema)) },
      },
      description: "One entry per known provider",
    },
    401: {
      content: { "application/json": { schema: ErrorSchema } },
      description: "Missing or invalid API key",
    },
    403: {
      content: { "application/json": { schema: ErrorSchema } },
      description: "Key lacks the read:system scope",
    },
  },
});

export function integrationRoutes(deps: AppDeps): OpenAPIHono<AppEnv> {
  const app = new OpenAPIHono<AppEnv>();

  app.openapi(integrationsRoute, async (c) => {
    const now = deps.now?.() ?? new Date();
    const env = deps.env as unknown as Record<string, string | undefined>;

    const [rows, coverageRows, gapRows] = await Promise.all([
      deps.prisma.integration.findMany(),
      deps.prisma.providerCoverage.findMany(),
      deps.prisma.coverageGap.findMany({ where: { resolvedAt: null } }),
    ]);

    const data = ALL_PROVIDERS.map((provider) => {
      const row = rows.find((candidate) => candidate.provider === provider) ?? null;
      const missing = REQUIRED_ENV[provider].filter(
        (name) => env[name] === undefined || env[name] === "",
      );
      const configured = missing.length === 0;

      // Coverage is per capability; the provider-level view takes the widest
      // span across capabilities and keeps the narrowest honesty.
      const coverages = coverageRows.filter((candidate) => candidate.provider === provider);
      const earliest = coverages
        .map((candidate) => candidate.earliestSyncedDate)
        .filter((value): value is Date => value !== null)
        .sort((a, b) => a.getTime() - b.getTime())[0];
      const latest = coverages
        .map((candidate) => candidate.latestSyncedDate)
        .filter((value): value is Date => value !== null)
        .sort((a, b) => b.getTime() - a.getTime())[0];

      const freshness = describeFreshness(
        row === null
          ? null
          : {
              enabled: row.enabled,
              configured,
              lastSuccessfulSyncAt: row.lastSuccessfulSyncAt,
              consecutiveFailures: row.consecutiveFailures,
              backoffUntil: row.backoffUntil,
              syncIntervalMinutes: row.syncIntervalMinutes,
            },
        coverages.length === 0
          ? null
          : {
              earliestSyncedDate: earliest === undefined ? null : dbDateToLocalDate(earliest),
              latestSyncedDate: latest === undefined ? null : dbDateToLocalDate(latest),
              backfillCompleted: coverages.every((candidate) => candidate.backfillCompleted),
              historyLimitReason:
                coverages.find((candidate) => candidate.historyLimitReason !== null)
                  ?.historyLimitReason ?? null,
              // Aggregated across capabilities, deduplicated by code. This
              // endpoint was dropping them entirely, which is the worst place
              // to drop them: it is the overview an operator reads to find out
              // what the data does NOT cover, and without these the empty gap
              // list was the only thing left to look at.
              limitations: dedupeLimitations(
                coverages.flatMap((candidate) => parseLimitations(candidate.limitations)),
              ),
            },
        now,
      );

      // A boolean cannot say WHY a provider is not syncing; this can.
      const enablement = resolveEnablement({
        enabled: row?.enabled ?? false,
        configuredAt: row?.configuredAt ?? null,
        disabledByOwnerAt: row?.disabledByOwnerAt ?? null,
        configured,
      });

      return {
        provider,
        enabled: row?.enabled ?? false,
        state: enablement.state,
        stateReason: enablement.reason,
        schedulable: enablement.schedulable,
        configured,
        externalUsername: row?.externalUsername ?? null,
        syncIntervalMinutes: row?.syncIntervalMinutes ?? 0,
        // Empty until an adapter is registered in Phase 3/4.
        capabilities: [...capabilitiesFor(provider)],
        freshness,
        // Never true. Stated as data, not prose, so a consumer cannot read an
        // empty gap list as a completeness guarantee.
        gapsProveCompleteness: false as const,
        coverageGaps: gapRows
          .filter((gap) => gap.provider === provider)
          .map((gap) => ({
            capability: gap.capability,
            startDate: dbDateToLocalDate(gap.startDate),
            endDate: dbDateToLocalDate(gap.endDate),
            reason: gap.reason,
            detail: gap.detail,
          })),
      };
    });

    return c.json({ data, meta: buildMeta(c, deps) }, 200);
  });

  return app;
}
