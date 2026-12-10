/**
 * Creates and migrates the database the integration tests are allowed to wipe.
 *
 *   bun run db:test:setup
 *
 * Integration tests TRUNCATE tables. Pointing them at the development database
 * silently destroys real synced data, so they run against a separate one:
 * `TEST_DATABASE_URL` if set, otherwise the dev database name with `_test`
 * appended (see tests/helpers/app.ts).
 *
 * Idempotent: safe to re-run. It creates the database if missing and applies
 * migrations every time, so it also doubles as "bring the test database up to
 * date after a schema change".
 */
import { Client } from "pg";
import { parseEnv } from "../src/config/env.ts";

const env = parseEnv(process.env);

function targetUrl(): string {
  const explicit = process.env["TEST_DATABASE_URL"];
  if (explicit !== undefined && explicit.trim() !== "") return explicit;
  const url = new URL(env.DATABASE_URL);
  const name = url.pathname.replace(/^\//, "");
  if (name.endsWith("_test")) return env.DATABASE_URL;
  url.pathname = `/${name}_test`;
  return url.toString();
}

const testUrl = targetUrl();
const testName = new URL(testUrl).pathname.replace(/^\//, "");

if (testName === new URL(env.DATABASE_URL).pathname.replace(/^\//, "")) {
  process.stderr.write(
    "Refusing to continue: the test database resolves to the SAME database as\n" +
      "DATABASE_URL. Set TEST_DATABASE_URL to something separate.\n",
  );
  process.exit(1);
}

// Connect to the maintenance database to issue CREATE DATABASE, which cannot
// run inside a transaction or against the database being created.
const adminUrl = new URL(testUrl);
adminUrl.pathname = "/postgres";

const admin = new Client({ connectionString: adminUrl.toString() });
await admin.connect();
try {
  const existing = await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [testName]);
  if (existing.rowCount === 0) {
    // Identifier cannot be parameterised; testName comes from our own URL and
    // is quoted defensively.
    await admin.query(`CREATE DATABASE "${testName.replace(/"/g, '""')}"`);
    process.stdout.write(`created database ${testName}\n`);
  } else {
    process.stdout.write(`database ${testName} already exists\n`);
  }
} finally {
  await admin.end();
}

// Apply migrations to it. Prisma reads DATABASE_URL via prisma.config.ts, so
// the override is passed through the child process environment.
const migrate = Bun.spawnSync({
  cmd: ["npx", "--no-install", "prisma", "migrate", "deploy"],
  env: { ...process.env, DATABASE_URL: testUrl },
  stdout: "pipe",
  stderr: "pipe",
});

const output = new TextDecoder().decode(migrate.stdout) + new TextDecoder().decode(migrate.stderr);
for (const line of output.split("\n")) {
  if (/migration|applied|up to date|Error|error/i.test(line) && !/npm notice/i.test(line)) {
    process.stdout.write(`${line}\n`);
  }
}

if (migrate.exitCode !== 0) {
  process.stderr.write(`\nprisma migrate deploy failed (exit ${migrate.exitCode})\n`);
  process.exit(migrate.exitCode ?? 1);
}

process.stdout.write(`\ntest database ready: ${testName}\nRun: bun test\n`);
