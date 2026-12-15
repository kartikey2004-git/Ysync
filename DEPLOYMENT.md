# Deploying and operating YSync

This document covers deployment inputs, procedures, and operational checks supported by the repository. It does not assert that a particular external deployment or provider configuration is currently active. [SYSTEM.md](SYSTEM.md) is the authority for data semantics and failure boundaries; [apps/web/README.md](apps/web/README.md) describes browser behavior.

## Topology and prerequisites

A running installation needs a browser-accessible web application, a WebSocket-capable server process, PostgreSQL with the checked-in schema, and Redis reachable by every server instance. The configured bootstrap creates one Prisma persistence adapter and Redis adapters for sequence allocation, presence, and pub/sub (`apps/server/src/bootstrap.ts`). Cross-instance editing assumes all instances use the **same** PostgreSQL database and Redis namespace. Redis pub/sub is ephemeral; the application does not repair missed messages in an already active room. Keep the Redis sequence keys available for as long as PostgreSQL document history is retained: the server does not restore counters from `Document.latestSeq` after Redis loss (`apps/server/src/seq/RedisSeqAllocator.ts`, `roomManager.ts`).

The repository does not declare a Node `engines` range. Its container uses Node 22 Alpine; the root package declares pnpm 9.15.9. `docker-compose.yml` supplies local PostgreSQL 16 and Redis 7 with host ports 5432 and 6379. It does not start the application. Select runtime and network settings appropriate to the chosen platform, then validate the actual WebSocket upgrade path and connection lifetime there.

| Packaged entry point | What the repository implements | Platform-specific limit to verify |
| --- | --- | --- |
| Standalone server, `apps/server/src/index.ts` | Calls `createConfiguredServer()`, attaches Express/`ws`, and listens on `PORT` (default 8080). WebSocket upgrades are not path-restricted by this entry point. | The host must route HTTP and WebSocket traffic to the listening port and allow long-lived connections. |
| Alternate function entry, `apps/server/api/ws.ts` | Exports the configured HTTP server without listening and restricts WebSocket upgrades to `/api/ws`. `apps/server/vercel.json` sets `fluid: true` and `maxDuration: 300` for that function. | The actual platform must support this exported-server adapter, upgrade routing, and the configured lifetime. The source does not prove those conditions or a successful rollout. |
| Root `Dockerfile` | Multi-stage Node 22 image builds server dependencies, generates Prisma Client, and runs `tsx src/index.ts` as a non-root user. It excludes `apps/web`. | Inject production URLs and origin settings at runtime; the image does not run migrations or the frontend. |
| Web app, `apps/web` | `next build` is the standard build. `next.config.ts` requests standalone output. | Verify the selected runtime and that its browser bundle contains the intended WebSocket URL. |

The Dockerfile installs pnpm 12.6.0 with `--no-frozen-lockfile`, which differs from the root `packageManager` declaration. That is a reproducibility discrepancy in checked-in configuration. Its comment attributes use of `tsx` to extensionless generated Prisma imports, while the current generator sets `importFileExtension = "js"` (`packages/database/prisma/schema.prisma`). The runtime command **does** use `tsx`; the older comment's rationale is not established by the current generator configuration. No deployment procedure should assume the built `dist/index.js` is the executed image entry point.

## Configuration contract

| Variable | Consumer | Required behavior and failure mode |
| --- | --- | --- |
| `DATABASE_URL` | Server bootstrap and Prisma CLI config | Required by bootstrap when `NODE_ENV=production`; otherwise bootstrap falls back to local Compose credentials. Prisma config loads root `.env` and resolves this value while evaluating config. It is used by the PostgreSQL adapter at runtime. |
| `REDIS_URL` | Server bootstrap | Required in production; otherwise defaults to `redis://localhost:6379`. The code uses `ioredis`, so supply a Redis protocol endpoint understood by that client. |
| `ALLOWED_ORIGINS` | Server bootstrap / WebSocket upgrade | Comma-separated exact Origin values, trimmed of whitespace. A nonempty list rejects missing or nonmatching Origin headers with HTTP 403. Missing/empty disables the check. It is not authentication or document authorization. |
| `PORT` | Standalone server only | Converted with `Number`, default 8080. The code does not validate numeric range or NaN before `listen`. |
| `NEXT_PUBLIC_WS_URL` | Browser client | Full WebSocket URL, default `ws://localhost:8080`. Include `/api/ws` when using the alternate function entry. Provide it during the frontend build for the intended deployment; the variable is referenced in browser code. |
| `NODE_ENV` | Bootstrap and logger | Production disables local URL fallbacks and selects JSON/info logging defaults. Other values permit fallbacks and development logging. |
| `LOG_LEVEL` | Logger | Overrides default Winston level. |
| `K_SERVICE`, `K_REVISION` | Logger | Included as optional Cloud Run metadata when present. |

`.env.example` contains local Compose values. `packages/database/prisma.config.ts` loads the root `.env` for Prisma commands, but `apps/server/src/index.ts` does not load dotenv. A root `.env` alone therefore does not set the standalone server's process environment. Export or inject variables through the launcher or platform. Keep credentials out of `NEXT_PUBLIC_` variables and browser assets. The repository gitignores `.env` and `.env.*` except `.env.example` (`.gitignore`).

## Build and migration sequence

The workspace packages expose compiled `dist` entry points. The root `build:server` script generates Prisma Client and builds CRDT, database, protocol, then server; `build:web` builds CRDT, protocol, then web (`package.json`). Build with the workspace manifest and lockfile in scope. The Dockerfile supplies a placeholder `DATABASE_URL` to satisfy Prisma configuration during client generation; runtime must receive the real URL.

Apply the two checked-in migrations before serving application traffic. They create `Document`, `Operation`, and `Snapshot` and add the operation formatting columns (`packages/database/prisma/migrations`, `schema.prisma`). The supported workspace commands are:

```sh
pnpm --filter @ysync/database db:generate
pnpm --filter @ysync/database db:deploy
```

`db:deploy` invokes `prisma migrate deploy`; `db:migrate` invokes the development migration workflow (`packages/database/package.json`). `apps/server/scripts/migrate.sh` is a manual wrapper around the deploy command and is not invoked by the Dockerfile or server startup. There is no automatic schema migration or schema readiness check in bootstrap. A server can answer HTTP health requests even while document loads fail because migrations or database access are missing.

For a rollout, use a database URL with permission to apply the migrations for the migration step, then supply the intended runtime URL to the server. Validate migration completion before routing edit traffic. The repository does not encode a specific external database provider, pooled/direct URL policy, secret store, or release orchestrator; those choices need separate infrastructure validation.

## Startup, liveness, and shutdown

The standalone server constructs adapters synchronously and starts listening without awaiting a PostgreSQL or Redis readiness probe. `GET /health` and `GET /api/ws` respond `{ok: true}` if Express handles the request, regardless of database, Redis, or migration state (`apps/server/src/server.ts`). Treat them as HTTP process checks only. A functional readiness check must perform a WebSocket join and a persistence-backed operation against the intended dependencies.

`apps/server/src/index.ts` logs unhandled rejections and uncaught exceptions. It does not implement signal handling, stop accepting sockets, flush rooms, close Redis/Prisma clients, or wait for in-flight operations on termination. `RoomManager.close` clears room timers/map only; adapter `close` methods exist but are not called by that entry point. A process can therefore terminate between local broadcast, Redis publish, and PostgreSQL append. The recovery consequences are in [SYSTEM.md](SYSTEM.md#edit-propagation-and-acknowledgment).

Winston logs to console. Default level is debug in nonproduction and info in production; production formatting is JSON with service, environment, and instance metadata (`apps/server/src/logger.ts`). Operation logs include document IDs, replica IDs, sequence numbers, and a bounded list of operation IDs; errors can include stacks. Use those fields to correlate join, allocation, publish, append, snapshot, and eviction events. The logger does not provide metrics, tracing, or an alerting pipeline.

## Functional verification

Perform these checks against the chosen runtime and actual infrastructure. Each tests a different boundary; passing one does not imply the others.

1. Confirm the intended HTTP entry point responds, then establish a WebSocket upgrade at the exact configured path with an allowed Origin. A 200 response from `/api/ws` is an HTTP check, not proof of upgrade support.
2. Join a fresh document from two clients and confirm the `sync`/`snapshot` response. Send a valid insert from one client; observe `broadcast-op` on the other and `ack` on the sender. An ack means the origin append returned, with the duplicate-skipping limit described in [SYSTEM.md](SYSTEM.md#catch-up-persistence-and-snapshots).
3. Reconnect from a client with an older sequence and confirm either an incremental `sync` or full `snapshot` according to the room's coverage floor. Repeat after a server restart to exercise PostgreSQL hydration.
4. If using multiple server instances, put clients on different instances and confirm Redis fan-out. Verify the same PostgreSQL/Redis resources and stable Redis sequence keys are used by all instances. A successful single-instance test does not cover this path.
5. Exercise presence update, heartbeat/expiry, and leave. The join path does not send an initial roster, so wait for a peer update rather than expecting immediate presence on join.

`apps/server/scripts/smoke-deployment.mjs` is a manual WebSocket smoke client that tests join, ack, broadcast, presence, and replay. Set `YSYNC_WS_URL` and `YSYNC_ORIGIN` to the intended environment; otherwise it uses hardcoded public defaults, which are not evidence of current deployment ownership or health. The `benchmark:latency` and `benchmark:storage` scripts are manual experiments. In particular, `storageGrowthBenchmark.ts` simulates RGA operations in memory and prints a claimed operation-row bound; it does not measure PostgreSQL row count, old snapshots, or concurrent snapshot races. Treat its output as a scenario report, not a storage guarantee.

The root `npm test` invokes workspace suites. CRDT and protocol tests are local. Server PostgreSQL/Redis integration suites probe their services and skip when unreachable. The web Vitest include pattern (`apps/web/vitest.config.ts`) does not match its nested test file, so the root command currently exits at the web workspace with no test files. See [test evidence and gaps](SYSTEM.md#test-evidence-and-gaps).

## Troubleshooting by boundary

| Symptom | Check in code/runtime | Interpretation |
| --- | --- | --- |
| HTTP check succeeds, join fails with `INTERNAL_ERROR` | `RoomManager.getOrCreateRoom` load/subscription logs; database migrations, URL, Redis availability | HTTP routes do not probe dependencies. A load or subscription error prevents room creation. |
| Upgrade rejected with 403 | `ALLOWED_ORIGINS` and request Origin; standalone vs `/api/ws` path | Exact Origin matching applies only when a nonempty list is configured. A path mismatch may fail before protocol exchange. |
| Edit returns `SEQ_ALLOC_FAILED` | Redis sequence allocator connectivity/errors | The manager did not apply that batch. The browser keeps it in its outbox unless other state handling removes it. |
| Peer saw an edit but sender receives `PERSIST_FAILED` | PostgreSQL append logs and operation rows | Fan-out preceded the failed append. The edit may exist only in live memory and other clients. |
| Sender receives `ack` but a restart loses a deletion | `(docId, opId)` uniqueness and delete target-ID key in `PrismaPersistenceStore` | The insert/delete key collision can skip the delete row despite successful batch transaction. |
| Same document differs between instances | Shared Redis/PostgreSQL endpoints, pub/sub errors, sequence values, room age | There is no missed-message replay or gap detector for live rooms. Recreating a room reloads persisted state, subject to persistence/snapshot limits. |
| Presence is absent or stale | Heartbeat, room sweep, publish, socket replacement, client presence map | Presence is best-effort and not sent as an initial roster. Stale socket cleanup can remove newer presence. |
| Restart reuses sequence numbers | Redis `doc:<docId>:seq` versus PostgreSQL `Document.latestSeq` | The server does not reconcile these values. Preserve or explicitly inspect Redis state before restoring traffic. |

These checks support diagnosis, not automatic repair. The source contains no administrative reconciliation command, failed-append queue, or durable event replay service. Preserve the relevant PostgreSQL and Redis state when investigating a divergence.
