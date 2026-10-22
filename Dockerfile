# syntax=docker/dockerfile:1

FROM node:22-alpine AS build
WORKDIR /app

RUN npm install -g pnpm@12.6.0

COPY pnpm-workspace.yaml pnpm-lock.yaml package.json tsconfig.base.json ./

COPY packages/crdt/package.json packages/crdt/
COPY packages/database/package.json packages/database/
COPY packages/protocol/package.json packages/protocol/
COPY packages/ui/package.json packages/ui/
COPY apps/server/package.json apps/server/

RUN pnpm install --no-frozen-lockfile

COPY packages ./packages
COPY apps/server ./apps/server

ENV DATABASE_URL="postgresql://build:build@localhost:5432/build"

RUN pnpm --filter @ysync/database db:generate

RUN pnpm --filter @ysync/crdt build \
 && pnpm --filter @ysync/database build \
 && pnpm --filter @ysync/protocol build \
 && pnpm --filter @ysync/server build

FROM node:22-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production

RUN addgroup -S ysync && adduser -S ysync -G ysync

COPY --from=build --chown=ysync:ysync /app/node_modules ./node_modules
COPY --from=build --chown=ysync:ysync /app/package.json ./package.json
COPY --from=build --chown=ysync:ysync /app/packages ./packages
COPY --from=build --chown=ysync:ysync /app/apps/server ./apps/server

USER ysync
WORKDIR /app/apps/server

EXPOSE 8080

CMD ["npx", "tsx", "src/index.ts"]
