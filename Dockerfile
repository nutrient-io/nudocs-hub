# NuDocs Hub (`nudocs-hub`): the hub (apps/hub) with the built web app, running its TypeScript
# sources with tsx. No secrets are read or baked in at build time; every setting comes from
# the environment at run time (see docs/SELF-HOSTING.md).
#
#   docker build -t nudocs-hub:local .
# The source build and runtime are independent of the Nutrient Web SDK.
#
# Node matches .nvmrc / engines (22) at the exact version the tests run on.

ARG NODE_IMAGE=node:22.24.0-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070

# ---- pnpm at the version in package.json "packageManager" ----
FROM ${NODE_IMAGE} AS pnpm
ENV COREPACK_HOME=/corepack \
    COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable && corepack prepare pnpm@10.23.0 --activate
WORKDIR /app
# Every workspace manifest, so the frozen lockfile matches the workspace exactly.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/hub/package.json apps/hub/
COPY apps/web/package.json apps/web/
COPY packages/core/package.json packages/core/
COPY packages/sandbox/package.json packages/sandbox/
COPY packages/cli/package.json packages/cli/

# ---- build the web app and its distribution notices ----
FROM pnpm AS web
RUN pnpm install --frozen-lockfile
COPY packages/sandbox/src packages/sandbox/src
COPY packages/sandbox/tsconfig.json packages/sandbox/
COPY tsconfig.base.json ./
COPY apps/web apps/web
RUN pnpm build:web
# Vite includes the licenses of the dependencies used by the built web app.
RUN mkdir distribution && mv apps/web/dist/THIRD-PARTY-NOTICES.md distribution/

# ---- production dependencies of the hub and its workspace packages only ----
FROM pnpm AS prod-deps
RUN pnpm install --frozen-lockfile --prod --filter "@artifact-hub/hub..."

# ---- runtime ----
FROM ${NODE_IMAGE} AS runtime
ENV NODE_ENV=production \
    HOST=:: \
    PORT=8080 \
    WEB_DIST=/app/apps/web/dist
WORKDIR /app
COPY LICENSE NOTICE ./
COPY --from=web /app/distribution/ ./
COPY --from=prod-deps /app/node_modules node_modules
COPY --from=prod-deps /app/apps/hub/node_modules apps/hub/node_modules
COPY --from=prod-deps /app/packages/core/node_modules packages/core/node_modules
COPY --from=prod-deps /app/packages/sandbox/node_modules packages/sandbox/node_modules
COPY package.json ./
COPY apps/hub/package.json apps/hub/
COPY apps/hub/src apps/hub/src
COPY packages/core/package.json packages/core/
COPY packages/core/src packages/core/src
# The migrator resolves drizzle/ relative to packages/core/src/db (MIGRATIONS_FOLDER).
COPY packages/core/drizzle packages/core/drizzle
COPY packages/sandbox/package.json packages/sandbox/
COPY packages/sandbox/src packages/sandbox/src
COPY skills/artifact-hub skills/artifact-hub
COPY --from=web /app/apps/web/dist apps/web/dist
# Pre-create the default persistent blob directory owned by `node` so named Docker volumes inherit ownership.
# Restrictive checkout or dependency-cache umasks can leave root-owned files unreadable
# by node. Only adjust paths that need it to avoid copying whole layers on normal builds.
RUN find /app \( -type f ! -perm -004 -o -type d ! -perm -005 \) -exec chmod a+rX {} + \
    && mkdir -p /var/lib/nudocs-hub/blobs && chown -R node:node /var/lib/nudocs-hub
# Build metadata injected at image build time (placed after COPY layers to keep build cache warm).
ARG APP_VERSION=0.0.0-dev
ARG GIT_SHA=unknown
ENV APP_VERSION=${APP_VERSION} \
    GIT_SHA=${GIT_SHA}
# The sources and dependencies are read-only to the process; tsx's transform cache goes to /tmp.
USER node
WORKDIR /app/apps/hub
EXPOSE 8080
# Exec form: node is PID 1 and receives SIGTERM directly (server.ts drains and exits 0).
# Migrations are NOT run here; the deploy's release step runs:
#   node --import tsx /app/packages/core/src/cli/migrate.ts
CMD ["node", "--import", "tsx", "src/server.ts"]
