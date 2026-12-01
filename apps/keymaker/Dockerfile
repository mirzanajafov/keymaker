FROM node:24.21.0-slim AS build
RUN corepack enable
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/migrate/package.json packages/migrate/
COPY packages/zookie/package.json packages/zookie/
COPY apps/keymaker/package.json apps/keymaker/
RUN pnpm install --frozen-lockfile --filter @keymaker/service...
COPY packages/migrate packages/migrate
COPY packages/zookie packages/zookie
COPY apps/keymaker apps/keymaker
RUN pnpm --filter @keymaker/service... build \
  && pnpm --config.inject-workspace-packages=true --filter @keymaker/service deploy --prod /out

FROM node:24.21.0-slim
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /out /app
USER node
CMD ["node", "dist/main.js"]
