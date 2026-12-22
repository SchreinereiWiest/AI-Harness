FROM node:24.22.3-bookworm-slim AS dependencies
WORKDIR /workspace
ENV PNPM_HOME=/pnpm
ENV PATH=/pnpm:$PATH
RUN npm install --global pnpm@12.9.0 --no-audit --no-fund
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/backend/package.json apps/backend/
COPY apps/frontend/package.json apps/frontend/
COPY packages/shared/package.json packages/shared/
RUN pnpm --filter @ai-harness/frontend... install --frozen-lockfile

FROM dependencies AS dev
COPY packages/shared packages/shared
COPY apps/frontend apps/frontend
WORKDIR /workspace/apps/frontend
EXPOSE 5175
CMD ["pnpm", "dev"]

FROM dev AS build
RUN pnpm build

FROM nginx:1.28.3-alpine AS production
COPY apps/frontend/nginx.conf /etc/nginx/nginx.conf
COPY --from=build /workspace/apps/frontend/dist /usr/share/nginx/html
USER 101:101
EXPOSE 8080
ENTRYPOINT ["nginx"]
CMD ["-g", "daemon off;"]
