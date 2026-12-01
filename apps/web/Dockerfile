FROM node:24.21.0-slim AS build
RUN corepack enable
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/migrate/package.json packages/migrate/
COPY packages/zookie/package.json packages/zookie/
COPY apps/web/package.json apps/web/
RUN pnpm install --frozen-lockfile --filter @keymaker/web...
COPY packages/migrate packages/migrate
COPY packages/zookie packages/zookie
COPY apps/web apps/web
RUN pnpm --filter @keymaker/web... build

FROM node:24.21.0-slim
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app/apps/web/.next/standalone ./
COPY --from=build /app/apps/web/.next/static apps/web/.next/static
COPY --from=build /app/apps/web/gate apps/web/gate
COPY --from=build /app/apps/web/migrations apps/web/migrations
USER node
CMD ["node", "apps/web/gate/main.ts"]
