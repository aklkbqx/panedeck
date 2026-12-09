# syntax=docker/dockerfile:1

FROM oven/bun:1-alpine AS builder
WORKDIR /app

COPY package.json bun.lock ./
COPY backend/package.json ./backend/
COPY web/package.json ./web/
RUN bun install --frozen-lockfile

COPY backend ./backend
COPY web ./web
COPY profiles ./profiles

RUN bun run --cwd web build

FROM oven/bun:1-alpine AS runtime
WORKDIR /app

RUN mkdir -p /data && chown -R bun:bun /data /app

COPY --from=builder --chown=bun:bun /app/package.json /app/bun.lock ./
COPY --from=builder --chown=bun:bun /app/node_modules ./node_modules
COPY --from=builder --chown=bun:bun /app/backend ./backend
COPY --from=builder --chown=bun:bun /app/web/dist ./web/dist
COPY --from=builder --chown=bun:bun /app/profiles ./profiles

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3190 \
    PANEDECK_RUNTIME_MODE=hub \
    PANEDECK_MANAGED_GATEWAY=1 \
    PANEDECK_CONFIG_DIR=/data \
    PANEDECK_STATE_DIR=/data

USER bun
EXPOSE 3190

HEALTHCHECK --interval=10s --timeout=3s --start-period=8s --retries=3 \
  CMD bun -e "const r = await fetch('http://127.0.0.1:3190/healthz'); if (!r.ok) process.exit(1)"

CMD ["bun", "run", "backend/src/hub-supervisor.ts"]
