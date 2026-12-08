/**
 * GET /api/v1/me - the owner profile.
 *
 * Private: requires a key with `read:profile` (or `read:all`). The public,
 * portfolio-safe projection of this data is produced by toPublicProfile() and
 * is not exposed on this route - a public variant will be added to the
 * allowlist explicitly when it is needed, rather than by loosening this one.
 */
import { createRoute, OpenAPIHono } from "@hono/zod-openapi";
import { errors } from "../../lib/errors.ts";
import { requireScope } from "../middleware/auth.ts";
import { buildMeta } from "../meta.ts";
import { envelope, ErrorSchema, ProfileSchema } from "../schemas/common.ts";
import type { AppDeps, AppEnv } from "../types.ts";

const meRoute = createRoute({
  method: "get",
  path: "/me",
  tags: ["Profile"],
  summary: "The owner profile",
  security: [{ bearerAuth: [] }],
  middleware: [requireScope("read:profile")] as const,
  responses: {
    200: {
      content: { "application/json": { schema: envelope(ProfileSchema) } },
      description: "The profile",
    },
    401: {
      content: { "application/json": { schema: ErrorSchema } },
      description: "Missing or invalid API key",
    },
    403: {
      content: { "application/json": { schema: ErrorSchema } },
      description: "Key lacks the read:profile scope",
    },
    404: {
      content: { "application/json": { schema: ErrorSchema } },
      description: "No profile has been seeded yet",
    },
  },
});

export function meRoutes(deps: AppDeps): OpenAPIHono<AppEnv> {
  const app = new OpenAPIHono<AppEnv>();

  app.openapi(meRoute, async (c) => {
    const profile = await deps.prisma.profile.findUnique({ where: { id: 1 } });
    if (profile === null) {
      // A missing singleton is a setup problem, not an empty result, so it is
      // a 404 with a pointer rather than a null payload.
      throw errors.notFound("Profile (run `bun run db:seed` to create it)");
    }

    return c.json(
      {
        data: {
          displayName: profile.displayName,
          headline: profile.headline,
          bio: profile.bio,
          email: profile.email,
          avatarUrl: profile.avatarUrl,
          locationLabel: profile.locationLabel,
          websiteUrl: profile.websiteUrl,
          timezone: profile.timezone,
          createdAt: profile.createdAt.toISOString(),
          updatedAt: profile.updatedAt.toISOString(),
        },
        meta: buildMeta(c, deps),
      },
      200,
    );
  });

  return app;
}
