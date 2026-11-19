FROM node:24.21.0-slim AS build
RUN corepack enable
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY bench/b-prototype/package.json bench/b-prototype/
RUN pnpm install --frozen-lockfile --filter @keymaker/b-prototype
COPY bench/b-prototype bench/b-prototype
RUN pnpm --config.inject-workspace-packages=true --filter @keymaker/b-prototype deploy --prod /out

FROM node:24.21.0-slim
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /out /app
USER node
CMD ["node", "src/main.ts"]
