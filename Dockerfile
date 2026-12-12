
# Stage 1: Build
FROM node:22.21.0-bookworm-slim AS builder

COPY --from=oven/bun:1.3.14 /usr/local/bin/bun /usr/local/bin/bun

WORKDIR /app

COPY package.json bun.lock ./

RUN bun install --frozen-lockfile

COPY prisma ./prisma
COPY prisma.config.ts ./
COPY tsconfig.json ./
COPY src ./src

RUN DATABASE_URL="postgresql://placeholder:placeholder@localhost:5432/placeholder" \
    bun run db:generate

# Stage 2: Runtime
FROM oven/bun:1.3.14-slim AS runtime

WORKDIR /app

ENV NODE_ENV=production
ENV PORT=3000

COPY package.json bun.lock ./

RUN bun install --frozen-lockfile --production

COPY --from=builder --chown=bun:bun /app/src ./src
COPY --from=builder --chown=bun:bun /app/tsconfig.json ./

USER bun

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
    CMD bun -e 'const r = await fetch("http://127.0.0.1:" + (process.env.PORT || "3000") + "/api/v1/health"); const j = await r.json(); if (!r.ok || j.data?.status !== "ok" || j.data?.database?.status !== "up") process.exit(1)'
    
CMD ["bun", "run", "src/index.ts"]
