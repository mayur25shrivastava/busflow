# Build context is the repository root:  docker build -f apps/api/Dockerfile .
# (docker-compose.yml does this for you.)

# ---- build: install everything, bundle the API with its workspace packages ----
FROM node:22-alpine AS build
RUN corepack enable
WORKDIR /repo

# Copy manifests first so the dependency layer is cached until a package.json/lockfile changes.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/api/package.json apps/api/
COPY packages/shared/package.json packages/shared/
COPY packages/observability/package.json packages/observability/
COPY packages/inventory/package.json packages/inventory/
COPY packages/state-machine/package.json packages/state-machine/
COPY packages/queue/package.json packages/queue/
RUN pnpm install --frozen-lockfile

COPY tsconfig.base.json ./
COPY packages packages
COPY apps/api apps/api
RUN pnpm --filter @busflow/api build

# Workspace packages are bundled into dist/ by tsup, so the runtime image only needs the
# third-party dependencies. Emit a package.json that lists just those.
RUN node -e "\
const p=require('./apps/api/package.json');\
const deps=Object.fromEntries(Object.entries(p.dependencies).filter(([k])=>!k.startsWith('@busflow/')));\
require('fs').writeFileSync('/repo/runtime-package.json', JSON.stringify({name:'busflow-api',version:p.version,private:true,dependencies:deps},null,2));"

# ---- runtime: small image, production deps only, non-root ----
FROM node:22-alpine AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /repo/runtime-package.json package.json
RUN npm install --omit=dev --no-audit --no-fund && npm cache clean --force
COPY --from=build /repo/apps/api/dist dist
USER node
EXPOSE 4000
# Liveness only (/health never touches Mongo/Redis); readiness is /ready.
HEALTHCHECK --interval=15s --timeout=3s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:${PORT:-4000}/health >/dev/null || exit 1
# `node` (not `npm start`) so SIGTERM reaches the process and graceful shutdown runs.
CMD ["node", "dist/server.js"]
