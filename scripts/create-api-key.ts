/**
 * Mints a personal API key.
 *
 *   bun run key:create -- --name "laptop" --scopes read:all
 *
 * The raw key is printed exactly once and is not recoverable afterwards: only
 * its SHA-256 hash and a non-secret prefix are stored (decision D10). It is
 * written to stdout and never passed to the logger, so it cannot end up in a
 * log file or a redaction test fixture.
 */
import { parseEnv } from "../src/config/env.ts";
import { createPrismaClient } from "../src/db/client.ts";
import { generateApiKey } from "../src/lib/api-keys.ts";

const DEFAULT_SCOPES = ["read:all", "read:profile", "read:system"] as const;

function parseArgs(argv: readonly string[]): {
  name: string;
  scopes: string[];
  expiresInDays: number | null;
} {
  let name = "local";
  let scopes: string[] = [...DEFAULT_SCOPES];
  let expiresInDays: number | null = null;

  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (flag === "--name" && value !== undefined) {
      name = value;
      i += 1;
    } else if (flag === "--scopes" && value !== undefined) {
      scopes = value
        .split(",")
        .map((scope) => scope.trim())
        .filter((scope) => scope.length > 0);
      i += 1;
    } else if (flag === "--expires-in-days" && value !== undefined) {
      const parsed = Number(value);
      if (!Number.isInteger(parsed) || parsed <= 0) {
        throw new Error("--expires-in-days must be a positive integer");
      }
      expiresInDays = parsed;
      i += 1;
    }
  }

  if (scopes.length === 0) throw new Error("At least one scope is required");
  return { name, scopes, expiresInDays };
}

const args = parseArgs(process.argv.slice(2));
const env = parseEnv(process.env);
const prisma = createPrismaClient({ databaseUrl: env.DATABASE_URL });

try {
  const generated = generateApiKey();
  const expiresAt =
    args.expiresInDays === null
      ? null
      : new Date(Date.now() + args.expiresInDays * 86_400_000);

  const created = await prisma.apiKey.create({
    data: {
      name: args.name,
      keyPrefix: generated.keyPrefix,
      keyHash: generated.keyHash,
      scopes: args.scopes,
      expiresAt,
    },
    select: { id: true, name: true, keyPrefix: true, scopes: true, expiresAt: true },
  });

  process.stdout.write(
    [
      "",
      "API key created. This is the only time the key is shown.",
      "",
      `  key:     ${generated.key}`,
      `  id:      ${created.id}`,
      `  name:    ${created.name}`,
      `  prefix:  ${created.keyPrefix}`,
      `  scopes:  ${created.scopes.join(", ")}`,
      `  expires: ${created.expiresAt?.toISOString() ?? "never"}`,
      "",
      "Use it as:",
      `  curl -H "Authorization: Bearer ${generated.key}" http://localhost:${env.PORT}/api/v1/me`,
      "",
    ].join("\n"),
  );
} finally {
  await prisma.$disconnect();
}
