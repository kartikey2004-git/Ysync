# Deploy YSync with Vercel, Neon, and Upstash

Checked against the repository and current service documentation on 15 December 2026. The production deployment described here is live. Credentials are stored in Vercel environment variables and are not checked into the repository.

## Architecture

| Component | Service | Repository code |
| --- | --- | --- |
| Next.js editor | Vercel project `ysync-web` | `apps/web` |
| Express and `ws` sync API | Vercel project `ysync-server` | `apps/server` |
| Durable documents and operations | Neon PostgreSQL | `packages/database` |
| Presence, sequence allocation, cross-instance pub/sub | Upstash Redis | `apps/server/src/{presence,seq,pubsub}` |

Both Vercel projects are connected to `kartikey2004-git/Ysync`. Vercel supports WebSockets in Functions, but each connection ends when its Function reaches its configured maximum duration. YSync's browser client already reconnects; verify that behavior after deployment. The existing root `Dockerfile` is for a container host and is not the Vercel backend entry point.

| Production resource | Value |
| --- | --- |
| Frontend | [ysync-web.vercel.app](https://ysync-web.vercel.app) |
| Backend HTTP check | [ysync-server.vercel.app/api/ws](https://ysync-server.vercel.app/api/ws) |
| Backend WebSocket | `wss://ysync-server.vercel.app/api/ws` |
| Neon project / database | `ysync-prod` (`proud-hall-80047424`) / `ysync` |
| Upstash Redis | `ysync-prod` (`060496b5-d0ff-4d00-bfad-1206e690548b`) |
| Vercel team | `kartikey-team` |

## 1. Prepare the repository

From the repository root, use the checked-in `pnpm-lock.yaml` and `pnpm-workspace.yaml` consistently. The root `package.json` pins `pnpm@9.15.9` and provides `build:server` and `build:web` scripts. The workspace packages `@ysync/crdt`, `@ysync/protocol`, and `@ysync/database` must be available to the two app builds.

The frontend is already a Next.js app. Do **not** use its `deploy:cf` script for Vercel; that script invokes the Cloudflare OpenNext adapter. Vercel should run the ordinary Next.js build.

The backend uses `apps/server/src/bootstrap.ts` for shared setup. `index.ts` calls `listen` for local/container use; `apps/server/api/ws.ts` exports the HTTP server for Vercel without listening. The Vercel function uses `/api/ws` for HTTP health checks and WebSocket upgrades. To maintain this adapter:

1. Keep the Vercel Function entry point free of `listen`; Vercel manages the HTTP server lifecycle.
2. Keep `/api/ws` in both the HTTP route and `WebSocketServer` path.
3. Run `pnpm build:server`, which generates Prisma Client with explicit `.js` imports and builds the workspace dependencies in order. `packages/database/prisma.config.ts` requires `DATABASE_URL` at generation time.
4. Keep Fluid Compute enabled and the Function `maxDuration` at 300 seconds on the current Hobby plan. Test reconnects after this duration.

The deployed adapter is in `apps/server/api/ws.ts`; deploying `apps/server/src/index.ts` or the root Dockerfile as a Vercel Function will not provide the intended WebSocket route.

## 2. Create Neon PostgreSQL

1. Create a Neon project and database in a region near the backend Function region.
2. Copy **both** connection strings from Neon's Connect dialog: a pooled URL for the running backend and a direct URL for Prisma migrations. Both should use TLS (`sslmode=require`).
3. In the backend Vercel project, set `DATABASE_URL` to the pooled URL for Production. Keep it secret; never use a `NEXT_PUBLIC_` prefix.
4. Run the checked-in migrations once against the **direct** URL before serving traffic. On your machine, put the direct URL in the repository root `.env` (already gitignored), then run:

   ```powershell
   pnpm --filter @ysync/database db:generate
   pnpm --filter @ysync/database db:deploy
   ```

   The migration command runs `prisma migrate deploy`. The Prisma config file loads the repository root `.env`. Remove or replace that local direct URL after migration if you will use `.env` for other tasks. Do not commit `.env` or print connection strings into build logs.

5. For future schema changes, commit generated migration files and run `db:deploy` against Neon before rolling out server code that depends on them. Use a Neon branch for migration rehearsals.

## 3. Create Upstash Redis

1. Create an Upstash Redis database in a region near the backend and Neon.
2. In Upstash's **TCP** connection tab, copy the TLS connection URL, which starts with `rediss://`.
3. Set the backend Vercel project's secret `REDIS_URL` to that TCP URL. The Upstash REST URL/token is a different interface and will not work with the current `ioredis` classes.
4. Keep Redis keys persistent: `RedisSeqAllocator` uses `INCR` as the shared per-document sequence source. Check the database's eviction policy and connection/command limits for the expected load.

`RedisPubSubBus` uses separate publisher and subscriber connections. `RedisPresenceStore` and `RedisSeqAllocator` create additional connections per live Function instance. Test cross-instance editing and watch Upstash connection counts and command usage.

## 4. Deploy the backend Vercel project

After the server Function entry point is implemented and committed:

1. The `ysync-server` project is linked to this Git repository with **Root Directory** `apps/server`, Node.js 24, build command `cd ../.. && pnpm build:server`, and access to source files outside the root directory. Vercel supports pnpm workspaces in monorepos.
2. Set `DATABASE_URL` (Neon pooled URL), `REDIS_URL` (Upstash `rediss://` URL), and `ALLOWED_ORIGINS` (the frontend's exact `https://` origin). `PORT` is only needed by the local/container entry point.
3. Ensure the build generates Prisma's client and builds in dependency order: `crdt`, `database`, `protocol`, then `server`. A backend build that only runs `tsc` in `apps/server` will not create those workspace outputs.
4. For future changes, deploy a preview first. Check `GET /api/ws`, then connect two clients to `/api/ws` and confirm edit propagation and Redis fan-out.
5. The production backend URL is `https://ysync-server.vercel.app`; its browser WebSocket URL is `wss://ysync-server.vercel.app/api/ws`.

Keep `ALLOWED_ORIGINS` synchronized with the exact frontend origin. Preview URLs require their own allowed origins or a deliberately designed preview-origin policy. Do not leave origin checking disabled in production.

## 5. Deploy the frontend Vercel project

1. The `ysync-web` project is linked to this Git repository with **Root Directory** `apps/web`, Framework Preset **Next.js**, Node.js 24, build command `cd ../.. && pnpm build:web`, and access to source files outside the root directory.
2. Use `next build` through the package's ordinary `build` script. Ensure Vercel installs workspace dependencies from the monorepo and can resolve `@ysync/crdt`, `@ysync/protocol`, and `@ysync/ui`.
3. Set `NEXT_PUBLIC_WS_URL` to the backend's full `wss://.../api/ws` URL in the frontend project's Production environment **before the build**. Next.js embeds `NEXT_PUBLIC_` values in browser JavaScript at build time; changing the value requires a new frontend build.
4. Deploy. Open the same `/doc/<slug>` in two browser sessions and confirm edits and presence appear in both.

If you use a custom frontend domain, update `ALLOWED_ORIGINS` on the backend and redeploy it before switching traffic.

## 6. Acceptance checks

- Backend `GET /api/ws` returns HTTP 200.
- Browser connects with `wss://` and no mixed-content or origin error.
- Two clients on the same document see each other's edits and presence.
- Clients connected to different backend Function instances still synchronize through Upstash pub/sub.
- A forced disconnect and a Function-duration disconnect reconnect and replay offline edits without data loss.
- After a backend restart, the document loads from Neon and sequence numbers continue correctly.
- Vercel logs do not contain Neon or Upstash credentials.

## Deployment status on 15 December 2026

- Both production Vercel deployments are ready and publicly accessible. The frontend homepage and `/doc/deploy-smoke` returned HTTP 200; backend `GET /api/ws` returned `{"ok":true}`.
- The two existing Prisma migrations were applied to the new Neon database using its direct connection URL. The backend runtime uses the pooled URL.
- `apps/server/scripts/smoke-deployment.mjs` connected multiple clients to production, verified join, edit acknowledgement, edit broadcast, presence, and operation replay.
- An edit written before the Git-triggered backend rollout replayed successfully after the new deployment. The 300-second Function timeout, browser reconnection after timeout, and cross-instance Redis fan-out remain to be exercised under a longer production test.
- The repository's `.env.example` contains local Docker URLs; production values are in Vercel. Keep `.env` gitignored.

## Official references

- [Vercel WebSocket support and Express/`ws` example](https://vercel.com/changelog/websocket-support-is-now-generally-available)
- [Vercel WebSocket app using Redis across Function instances](https://vercel.com/kb/guide/real-time-chat-websockets)
- [Vercel monorepo configuration](https://vercel.com/docs/monorepos)
- [Vercel Functions](https://vercel.com/docs/functions)
- [Neon connection strings and pooling](https://neon.com/faqs?a=05262ff7-f3c2-4e1d-a299-9ecd7dd1e6d9)
- [Upstash Redis TCP/TLS URL with `ioredis`](https://upstash.com/docs/redis/quickstarts/express)
- [Next.js build-time public environment variables](https://nextjs.org/docs/app/guides/environment-variables)
