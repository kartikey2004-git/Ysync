# YSync

YSync is a browser-based collaborative text editor. Each browser maintains a local sequence CRDT and sends operations over WebSocket. The server maintains active document rooms, uses Redis for sequence allocation, presence, and cross-instance fan-out, and stores operations and snapshots in PostgreSQL. The repository contains a Next.js frontend, an Express/`ws` server, and shared CRDT, protocol, database, and UI packages.

The editor supports text insertion and deletion, four boolean formatting marks exposed by the toolbar, remote cursor and selection display, and editing during a disconnection. The client queues operations locally and resends them after reconnecting. **The implementation does not guarantee lossless offline recovery or globally ordered delivery**; [SYSTEM.md](SYSTEM.md) specifies the actual consistency and failure boundaries.

## Architecture at a glance

| Part | Role | Entry point |
| --- | --- | --- |
| [`apps/web`](apps/web/README.md) | Next.js pages, Quill editor, local RGA, IndexedDB state, WebSocket client | `src/app/page.tsx`, `src/app/doc/[slug]/page.tsx` |
| [`apps/server`](apps/server/README.md) | HTTP and WebSocket endpoints, active rooms, coordination and persistence adapters | `src/index.ts`, `api/ws.ts` |
| [`packages/crdt`](packages/crdt/README.md) | Operation model, merge behavior, and snapshot representation | `src/rga.ts` |
| [`packages/protocol`](packages/protocol/README.md) | Zod schemas for client and server messages | `src/messages.ts` |
| [`packages/database`](packages/database/README.md) | Prisma schema, migrations, and PostgreSQL client | `prisma/schema.prisma` |
| [`packages/ui`](packages/ui/README.md) | Reusable UI primitive and class helper; not currently imported by web source | `src/components/button.tsx` |

The homepage generates an eight-character UUID prefix for a new route or opens a supplied slug. The route slug is the document ID. Navigating to a route does not reserve a document or establish ownership; a database `Document` row appears when an operation is persisted. There is no login or document access control in the current application. Sources: `apps/web/src/app/page.tsx`, `apps/server/src/persistence/PrismaPersistenceStore.ts`.

## Local development

Use a Node installation capable of running the declared workspace dependencies; the container build uses Node 22. The root `package.json` declares pnpm 9.15.9. Docker Compose supplies local PostgreSQL 16 and Redis 7. The applications run separately. From the repository root:

```sh
pnpm install
docker compose up -d
```

Supply `DATABASE_URL` and `REDIS_URL` from `.env.example` to the **server process**, generate the Prisma client, apply the checked-in migrations, and build the shared packages before starting development servers:

```sh
pnpm --filter @ysync/database db:generate
pnpm --filter @ysync/database db:deploy
pnpm --filter @ysync/crdt build
pnpm --filter @ysync/database build
pnpm --filter @ysync/protocol build
pnpm --filter @ysync/server dev
```

In another terminal, start `pnpm --filter @ysync/web dev`, then open the same `/doc/<slug>` in two browser sessions. The server defaults to port 8080; the web client defaults to `ws://localhost:8080`. Prisma CLI configuration reads the root `.env`, but the server entry point does **not** load it; export or inject the variables into the process. Details and other deployment entry points are in [DEPLOYMENT.md](DEPLOYMENT.md).

## Documentation and verification

- [SYSTEM.md](SYSTEM.md) is the canonical reference for data semantics, protocol, distributed coordination, guarantees, and failure modes.
- [DEPLOYMENT.md](DEPLOYMENT.md) covers runtime topology, configuration, migrations, operational checks, and troubleshooting.
- [apps/web/README.md](apps/web/README.md) covers frontend lifecycle, local state, synchronization, and development.
- [apps/server/README.md](apps/server/README.md) covers server composition, WebSocket lifecycle, adapters, room management, and local testing.
- Package references: [CRDT](packages/crdt/README.md), [protocol](packages/protocol/README.md), [database](packages/database/README.md), and [UI](packages/ui/README.md).

`npm test` invokes workspace test scripts. The CRDT, protocol, and server suites can run independently; Redis/PostgreSQL integration tests skip when their services are unreachable. The current web Vitest include pattern misses its existing test file, so the root command ends with “No test files found” in that workspace. See [test coverage and gaps](SYSTEM.md#test-evidence-and-gaps). The benchmark scripts under `apps/server/scripts` report measurements, not service-level guarantees.
