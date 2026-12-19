# Build context is the repository root:  docker build -f apps/web/Dockerfile .
# Serves the built React app with nginx and proxies /api to the API, so the browser sees ONE origin
# (no CORS, and the SSE live-update stream goes through the same host).

FROM node:22-alpine AS build
RUN corepack enable
WORKDIR /repo
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/web/package.json apps/web/
COPY packages/shared/package.json packages/shared/
COPY packages/inventory/package.json packages/inventory/
RUN pnpm install --frozen-lockfile --filter @busflow/web...
COPY tsconfig.base.json ./
COPY packages/shared packages/shared
COPY packages/inventory packages/inventory
COPY apps/web apps/web
RUN pnpm --filter @busflow/web build

FROM nginx:1.27-alpine AS runtime
COPY apps/web/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /repo/apps/web/dist /usr/share/nginx/html
EXPOSE 8080
HEALTHCHECK --interval=15s --timeout=3s --retries=3 CMD wget -qO- http://127.0.0.1:8080/healthz >/dev/null || exit 1
