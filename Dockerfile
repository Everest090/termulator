# Production image for the managed E2B runtime.
# Build: docker build -t coding-terminal .
# Run:   see DEPLOY.md for required secrets and the persistent volume.

FROM oven/bun:1.3.14-alpine@sha256:5acc90a93e91ff07bf72aa90a7c9f0fa189765aec90b47bdbf2152d2196383c0 AS build
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile
COPY index.html tsconfig.json vite.config.ts ./
COPY src ./src
RUN bun run build

FROM oven/bun:1.3.14-alpine@sha256:5acc90a93e91ff07bf72aa90a7c9f0fa189765aec90b47bdbf2152d2196383c0 AS runtime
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
COPY src/shared ./src/shared
COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN apk upgrade --no-cache \
    && apk add --no-cache su-exec \
    && chmod 0755 /usr/local/bin/docker-entrypoint.sh \
    && mkdir -p /data/workspaces \
    && chown -R bun:bun /data
EXPOSE 3000
VOLUME ["/data/workspaces"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["su-exec", "bun", "bun", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || '3000') + '/api/ready').then(async (r) => { const h = await r.json(); process.exit(r.ok && h.ready === true ? 0 : 1) }).catch(() => process.exit(1))"]
ENTRYPOINT ["/usr/local/bin/docker-entrypoint.sh"]
CMD ["bun", "run", "src/server/index.ts"]
