# syntax=docker/dockerfile:1.7
FROM node:22-alpine AS base
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH
RUN corepack enable && corepack prepare pnpm@9.15.0 --activate
WORKDIR /repo

FROM base AS build
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json tsconfig.base.json ./
COPY packages ./packages
COPY apps/worker ./apps/worker
RUN --mount=type=cache,id=pnpm,target=/pnpm/store pnpm install --frozen-lockfile --filter "@aegis/worker..."
RUN pnpm --filter @aegis/worker build \
 && pnpm --filter @aegis/worker deploy --prod /out \
 && cp -r apps/worker/dist /out/dist

FROM node:22-alpine
ENV NODE_ENV=production WORKER_PORT=8081
RUN apk add --no-cache tini wget
WORKDIR /app
COPY --from=build --chown=node:node /out ./
USER node
EXPOSE 8081
HEALTHCHECK --interval=15s --timeout=3s --start-period=20s CMD wget -qO- http://127.0.0.1:8081/healthz || exit 1
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "--enable-source-maps", "dist/index.js"]
