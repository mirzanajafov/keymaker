FROM node:24.21.0-slim AS build
RUN corepack enable
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY bench/bare/package.json bench/bare/
RUN pnpm install --frozen-lockfile --filter @keymaker/bare
COPY bench/bare bench/bare
RUN pnpm --config.inject-workspace-packages=true --filter @keymaker/bare deploy --prod /out

FROM node:24.21.0-slim
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /out /app
USER node
CMD ["node", "src/main.ts"]
