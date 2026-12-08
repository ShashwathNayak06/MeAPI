// Prisma 7 no longer accepts `url` inside the `datasource` block in
// schema.prisma (error P1012). Prisma Migrate reads the connection string from
// here instead; PrismaClient gets it separately via the pg driver adapter at
// runtime (see src/db/client.ts). Decision D14.
//
// The `dotenv/config` import is NOT optional: `env()` below does not read .env
// on its own, and without it every Prisma CLI command fails with
// "PrismaConfigEnvError: Cannot resolve environment variable: DATABASE_URL".
import "dotenv/config";
import { defineConfig, env } from "prisma/config";

export default defineConfig({
  schema: "prisma/schema.prisma",
  migrations: {
    path: "prisma/migrations",
    seed: "bun run prisma/seed.ts",
  },
  datasource: {
    url: env("DATABASE_URL"),
  },
});
