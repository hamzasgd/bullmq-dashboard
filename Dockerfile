# BullMQ Dashboard. Multi-stage: build the React UI, then ship only the
# server, the built UI and production dependencies.
#
#   docker build -t bullmq-dashboard .
#   docker compose up -d          (see docker-compose.yml)
#
# Debian (glibc) rather than Alpine so better-sqlite3 installs its prebuilt
# binary instead of compiling from source.

FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY index.html vite.config.js ./
COPY src ./src
RUN npm run build

FROM node:22-bookworm-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

FROM node:22-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production \
    PORT=3000 \
    # Inside a container the server must listen on all interfaces so the
    # published port reaches it. Who can reach that port is decided by the
    # `ports:` mapping (docker-compose.yml binds it to 127.0.0.1).
    HOST=0.0.0.0 \
    DB_PATH=/app/data/config.db

COPY --from=deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
COPY server ./server

# SQLite config DB (connections, users, profiles) lives on a volume.
RUN mkdir -p /app/data && chown node:node /app/data
VOLUME ["/app/data"]
USER node

EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
    CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/api/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

# JWT_SECRET and ENCRYPTION_KEY are required: the server refuses to start in
# production without real values.
CMD ["node", "server/index.js"]
