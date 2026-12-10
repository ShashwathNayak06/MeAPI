/**
 * Turns an integration on or off, recording the DECISION rather than just the
 * resulting boolean.
 *
 *   bun run integration:disable -- --provider wakatime
 *   bun run integration:enable  -- --provider wakatime
 *
 * Disabling stamps `disabled_by_owner_at`, which is what makes the choice
 * durable: a later `db:seed` adopts a configured-but-unadopted provider, and
 * must not undo a deliberate shut-off. Enabling clears that stamp.
 *
 * This is a script rather than an HTTP endpoint on purpose - the API is
 * read-only by design (D9), and one local administrative action does not
 * justify opening a write surface authenticated by the same keys that serve
 * public reads.
 */
import { parseEnv } from "../src/config/env.ts";
import { createPrismaClient } from "../src/db/client.ts";
import type { Provider } from "../src/generated/prisma/enums.ts";
import { resolveEnablement } from "../src/lib/integration-state.ts";

const PROVIDERS = ["GITHUB", "CODEFORCES", "LEETCODE", "WAKATIME"] as const;

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? undefined : process.argv[index + 1];
}

const action = process.argv.includes("--enable")
  ? "enable"
  : process.argv.includes("--disable")
    ? "disable"
    : undefined;
const raw = arg("provider");

if (action === undefined || raw === undefined) {
  process.stderr.write(
    "usage: --enable|--disable --provider <github|codeforces|leetcode|wakatime>\n",
  );
  process.exit(2);
}

const provider = raw.toUpperCase() as Provider;
if (!PROVIDERS.includes(provider as (typeof PROVIDERS)[number])) {
  process.stderr.write(`unknown provider "${raw}"; expected one of ${PROVIDERS.join(", ")}\n`);
  process.exit(2);
}

const env = parseEnv(process.env);
const prisma = createPrismaClient({ databaseUrl: env.DATABASE_URL });

const before = await prisma.integration.findUnique({ where: { provider } });
if (before === null) {
  process.stderr.write(`no integration row for ${provider}; run \`bun run db:seed\` first\n`);
  await prisma.$disconnect();
  process.exit(1);
}

const after = await prisma.integration.update({
  where: { provider },
  data:
    action === "disable"
      ? { enabled: false, disabledByOwnerAt: new Date() }
      : // Clearing the stamp is what lets a re-seed adopt it again.
        { enabled: true, disabledByOwnerAt: null },
});

/** Presence only - never a credential value. */
function credentialsPresent(target: Provider): boolean {
  switch (target) {
    case "GITHUB":
      return env.GITHUB_USERNAME !== undefined && env.GITHUB_TOKEN !== undefined;
    case "CODEFORCES":
      return env.CODEFORCES_HANDLE !== undefined;
    case "LEETCODE":
      return env.LEETCODE_USERNAME !== undefined;
    case "WAKATIME":
      return env.WAKATIME_OAUTH_TOKEN !== undefined;
    default:
      return false;
  }
}

const state = resolveEnablement({
  enabled: after.enabled,
  configuredAt: after.configuredAt,
  disabledByOwnerAt: after.disabledByOwnerAt,
  configured: credentialsPresent(provider),
});

process.stdout.write(
  `${provider}: ${action}d\n` +
    `  state       : ${state.state}\n` +
    `  schedulable : ${state.schedulable}\n` +
    (state.reason === null ? "" : `  reason      : ${state.reason}\n`),
);

await prisma.$disconnect();
