# syntax=docker/dockerfile:1
# Standalone flare-cd controller image: reconciliation loop, REST API and web UI.
#
#   docker build -t flare-cd .
#   docker run -p 8080:8080 -e FLARECD_DEMO=1 flare-cd          # demo against a fake Cloudflare API
#   docker run -p 8080:8080 -v flare-cd:/data \
#     -e CLOUDFLARE_API_TOKEN=... -e FLARECD_TOKENS=me:admin:... flare-cd

ARG NODE_VERSION=26

FROM node:${NODE_VERSION}-trixie-slim AS build
ENV PNPM_HOME=/pnpm \
    PATH=/pnpm:$PATH \
    CI=true
RUN npm install --global --allow-scripts=pnpm pnpm@12.26.0
WORKDIR /src
COPY . .
# Only the server and its workspace dependencies (which include the UI) are
# installed, so the Workers toolchain (wrangler/workerd) stays out of the image.
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm install --frozen-lockfile --store-dir /pnpm/store --filter "@flare-cd/server..." \
 && pnpm --filter "@flare-cd/server..." run build

FROM node:${NODE_VERSION}-trixie-slim
# git is required by the git CLI source provider.
RUN apt-get update \
 && apt-get install --yes --no-install-recommends git ca-certificates tini \
 && rm -rf /var/lib/apt/lists/* \
 && mkdir -p /data \
 && chown node:node /data
WORKDIR /app
COPY --from=build /src/apps/server/dist apps/server/dist
COPY --from=build /src/apps/ui/dist apps/ui/dist
# Example configuration repository used by FLARECD_DEMO=1.
COPY --from=build /src/examples/cf-config examples/cf-config
ENV NODE_ENV=production \
    FLARECD_DATA_DIR=/data \
    FLARECD_UI_DIR=/app/apps/ui/dist \
    PORT=8080
USER node
VOLUME ["/data"]
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || 8080) + '/healthz').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "apps/server/dist/main.mjs"]
