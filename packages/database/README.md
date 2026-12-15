# `@ysync/database`

This package owns YSync's PostgreSQL schema, checked-in Prisma migrations, Prisma client generation, and a small client factory. It does **not** implement document loading, operation serialization, snapshots, or retry policy; those belong to `apps/server/src/persistence/PrismaPersistenceStore.ts`. The server is its runtime consumer. The browser does not connect to PostgreSQL. See the [server README](../../apps/server/README.md#persistence-snapshots-and-room-lifecycle) for the adapter's behavior and [DEPLOYMENT.md](../../DEPLOYMENT.md#build-and-migration-sequence) for rollout order.

## Public surface and generated boundary

`src/index.ts` exports `createPrismaClient(databaseUrl)`, the generated `PrismaClient` and `Prisma` values, and generated `Document`, `Operation`, and `Snapshot` types. The factory constructs a `PrismaPg` adapter using the supplied connection string and returns a Prisma client; it does not run migrations, issue a readiness query, or manage a singleton (`src/client.ts`). Callers own disconnection. `PrismaPersistenceStore.close` calls `$disconnect`, but the standalone server does not currently invoke it during shutdown.

The generator in `prisma/schema.prisma` outputs an ESM client under `generated/prisma` with `.js` import extensions. The package's TypeScript build includes `src` and `generated`, and its npm export points to `dist/src/index.js`; generation must precede `build`. The generated directory is excluded from source control by `.gitignore`. A fresh checkout cannot compile or import this package's built entry point until generation and build complete (`package.json`, `tsconfig.json`, root `package.json`).

## Relational model

| Model | Stored role and constraints |
| --- | --- |
| `Document` | String primary key, `latestSeq` integer defaulting to zero, creation and update timestamps. This is metadata for the persisted document, not the complete document content. |
| `Operation` | Autoincrementing row ID, document ID, batch sequence, serialized operation ID, type-specific nullable fields, timestamp. Unique `(docId, opId)` and indexed `(docId, seq)`. |
| `Snapshot` | String ID, document ID, sequence `atSeq`, JSON state, timestamp. Indexed `(docId, atSeq)`. |

The schema declares no foreign keys from `Operation` or `Snapshot` to `Document`, no uniqueness constraint on snapshot sequence, and no database check constraint tying an operation type to its nullable payload fields (`prisma/schema.prisma`). The database can store rows that the server adapter would not normally produce. `seq`, `latestSeq`, and `atSeq` are Prisma `Int`/PostgreSQL integer fields; the Redis sequence allocator has no guard against exceeding that storage range. These constraints are storage facts, not a distributed ordering guarantee.

The first migration creates all three tables and their indexes; the second adds `targetId`, `mark`, and `formatValue` to `Operation` (`prisma/migrations/`). The server adapter uses those fields for formatting, while it stores a delete's target as `opId` rather than `targetId`. The unique operation key therefore collides with the insert that created the deleted node. That behavior is determined by server serialization and the shared CRDT's `opIdOf`, not by a special database rule; see [SYSTEM.md](../../SYSTEM.md#catch-up-persistence-and-snapshots).

## Persistence semantics in the consuming server

`PrismaPersistenceStore` loads a `Document`, then the newest snapshot ordered by `atSeq`, then later operation rows ordered by sequence and row ID. It appends a batch in one PostgreSQL transaction containing a `Document` upsert and `createMany(..., skipDuplicates: true)`. The upsert takes the greater sequence, so `latestSeq` does not regress when a lower-sequence append commits later. The transaction can succeed while duplicate operation IDs are skipped. A separate snapshot transaction creates a snapshot and deletes operation rows at or below `atSeq`; it does not delete older snapshots. These statements describe the current server consumer, not behavior automatically supplied by the schema (`apps/server/src/persistence/PrismaPersistenceStore.ts`).

The schema and transaction boundaries cannot make the in-memory room, Redis publish, browser outbox, and database commit atomic. A snapshot/append race can leave operations outside the selected snapshot while they are excluded from later loads. There is no row-level document lock or cross-store recovery procedure in this package. The full failure analysis belongs to [SYSTEM.md](../../SYSTEM.md#consistency-and-failure-boundaries).

## Configuration, migration, and verification

Prisma CLI configuration (`prisma.config.ts`) loads the repository root `.env` and requires `DATABASE_URL` when evaluating its datasource. This is separate from the runtime factory argument: the server passes its own environment-derived URL to `createPrismaClient`. The package offers `db:generate`, `db:migrate` (`prisma migrate dev`), `db:deploy` (`prisma migrate deploy`), and `build` scripts (`package.json`). The root build scripts generate first, then build this package before the server. Application startup does not run migrations or probe schema readiness.

There is no package-local `test` script. The server's `test/persistence.postgres.integration.test.ts` exercises this package through `PrismaPersistenceStore` against a reachable PostgreSQL service and skips otherwise; `test/persistence.inMemory.test.ts` covers the alternative adapter without PostgreSQL. Neither suite establishes correctness of concurrent snapshot/append interleavings or durability across all process failures. PostgreSQL must be reachable for migrations and runtime persistence; `DATABASE_URL` values and privileges are deployment inputs, not hardcoded by this package.
