FROM node:24.22.3-bookworm-slim AS node-base
WORKDIR /workspace

FROM node-base AS tooling
ENV PNPM_HOME=/pnpm
ENV PATH=/pnpm:$PATH
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates openssl \
    && rm -rf /var/lib/apt/lists/* \
    && npm install --global pnpm@12.9.0 --no-audit --no-fund
RUN install -d -m 0755 apps apps/backend apps/frontend packages packages/shared
COPY --chmod=0644 package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY --chmod=0644 apps/backend/package.json apps/backend/
COPY --chmod=0644 apps/frontend/package.json apps/frontend/
COPY --chmod=0644 packages/shared/package.json packages/shared/

FROM tooling AS dependencies
RUN pnpm --filter @ai-harness/backend... install --frozen-lockfile

FROM dependencies AS dev
COPY packages/shared packages/shared
COPY apps/backend apps/backend
WORKDIR /workspace/apps/backend
EXPOSE 5100
CMD ["sh", "-c", "pnpm db:generate && exec pnpm dev"]

FROM dev AS build
RUN pnpm build

FROM dependencies AS migration
COPY --chown=node:node apps/backend/prisma7.config.ts apps/backend/
COPY --chown=node:node apps/backend/prisma apps/backend/prisma
COPY --chown=node:node apps/backend/scripts apps/backend/scripts
COPY --chown=node:node apps/backend/src/config.ts apps/backend/src/config.ts
WORKDIR /workspace/apps/backend
USER node
CMD ["node", "scripts/migrate.mjs"]

FROM tooling AS production-dependencies
RUN pnpm --filter @ai-harness/backend... install --prod --frozen-lockfile

FROM node-base AS production
ENV NODE_ENV=production HOST=0.0.0.0
COPY --from=production-dependencies /workspace/node_modules ./node_modules
COPY --from=production-dependencies /workspace/apps/backend ./apps/backend
COPY --from=build /workspace/apps/backend/dist ./apps/backend/dist
WORKDIR /workspace/apps/backend
USER node
EXPOSE 5100
CMD ["node", "dist/src/server.js"]
