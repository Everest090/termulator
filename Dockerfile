# Production image for the managed E2B runtime.
# Build: docker build -t coding-terminal .
# Run:   see DEPLOY.md for required secrets and the persistent volume.

FROM oven/bun:1.3.14-alpine AS build
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile
COPY index.html tsconfig.json vite.config.ts ./
COPY src ./src
RUN bun run build

FROM oven/bun:1.3.14-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production \
    CONTAINER_RUNTIME=managed \
    PORT=3000 \
    TERMINAL_HOST=0.0.0.0 \
    TERMINAL_WORKSPACES_DIR=/data/workspaces
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production
COPY --from=build /app/dist ./dist
COPY src/server ./src/server
RUN mkdir -p /data/workspaces && chown -R bun:bun /data
USER bun
EXPOSE 3000
VOLUME ["/data/workspaces"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["bun", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || '3000') + '/api/health').then(async (r) => { const h = await r.json(); process.exit(r.ok && h.ok && h.runtime === 'managed' && h.containerImageReady && h.workspaceStoreReady && h.authConfigured && h.signInRequired ? 0 : 1) }).catch(() => process.exit(1))"]
CMD ["bun", "run", "src/server/index.ts"]
