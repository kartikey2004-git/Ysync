# YSync system reference

This is the canonical description of YSync's implemented behavior. Paths are relative to the repository root. The source code, schemas, and executable tests determine what the system does; a successful operation at one boundary is not evidence of success at another. [Deployment and operations](DEPLOYMENT.md) owns runtime procedures, and the [web application guide](apps/web/README.md) owns the browser's detailed lifecycle.

## System boundaries and state ownership

```mermaid
flowchart LR
  Q[Quill editor] --> C[DocumentClient and local RGA]
  C <--> I[(IndexedDB)]
  C <-->|JSON/WebSocket| T[Express and ws transport]
  T --> M[RoomManager]
  M --> R[In-memory Room/RGA]
  M <--> P[(PostgreSQL)]
  M <--> X[(Redis)]
  X <--> M2[Other RoomManager instances]
```

The browser owns an optimistic replica, its operation outbox, a last acknowledged sequence cursor, and a transient view of remote presence (`apps/web/src/lib/documentClient.ts`, `db.ts`). A server process owns one in-memory `Room` per loaded document, including the merged RGA, local socket map, sequence value, and post-snapshot operation log (`apps/server/src/room.ts`). PostgreSQL owns persisted operations, document metadata, and snapshots. Redis owns sequence counters and expiring presence data and transports ephemeral fan-out between processes (`apps/server/src/{persistence,presence,pubsub,seq}`). None of these stores is updated in one cross-system transaction.

`packages/crdt` is the data model and merge implementation; `packages/protocol` validates WebSocket message shapes; `packages/database` defines the relational schema and Prisma client. `apps/server/src/server.ts` is the protocol/transport boundary, while `RoomManager` coordinates state changes and external adapters. The in-memory adapters are used by tests and can be injected through `createServer`; the configured runtime in `bootstrap.ts` selects PostgreSQL and Redis adapters.

The implementation accommodates more than one server process through shared Redis and PostgreSQL. It does not establish a single document leader, distributed lock, global application order, or catch-up after a missed Redis pub/sub message. The distinction matters when interpreting a sequence number: it labels an allocated batch, but does not certify that every lower-numbered batch was applied by a particular room.

## Document semantics

`Rga` represents a linked sequence of nodes. An insert identifies its new node by a counter and replica ID, records the ID of the node after which it was created, and carries a string value and optional boolean formatting marks. A delete identifies an existing node and marks it as a tombstone. A format operation identifies a node, mark, and `true`/`null` value; the highest operation ID for that node/mark wins. Operation IDs compare first by counter and then lexicographically by replica ID. These rules are implemented in `packages/crdt/src/{rga,op,opId,node}.ts`.

Local insert, delete, and format positions are measured in **visible nodes**. Remote inserts whose origin is missing, and deletes/formats whose target is missing, wait in an in-memory pending map until an insert supplies that ID. Pending entries have no timeout, limit, or persistent representation. Reapplying an insert ID is ignored; reapplying a delete leaves its tombstone set; an older format decision is ignored. The implementation does not validate whether client-supplied IDs are globally unique or belong to the socket's replica ID, so those properties depend on well-behaved clients.

When several inserts are integrated after an anchor, the insertion scan orders them by operation ID. This and the per-mark format clock are the implemented conflict rules. The tests cover representative concurrent inserts, format conflicts, missing dependencies, and randomized delivery orders (`packages/crdt/test`). They do not prove convergence for every history, malicious input, or failure schedule. In particular, the protocol permits a string value of up to 4,000 characters in one insert, whereas the browser normally produces one insert per JavaScript string iterator element. Quill positions and selections use its own indexing model; RGA positions count nodes. Multicode-unit characters and externally supplied multi-character values can therefore make position translation inconsistent (`apps/web/src/lib/deltaToEdits.ts`, `packages/protocol/src/op.ts`).

`read()` returns visible text. The editor projection groups adjacent visible nodes with equal marks and appends Quill's terminal newline (`Rga.getContentsForEditor`). Snapshots preserve the sequence's node order, IDs, origins, tombstones, attributes, and per-mark clocks. Tombstone compaction removes deleted nodes' payload and formatting metadata but keeps their structural IDs and links, allowing later anchored operations to refer to them. Consequently, compaction does not bound node count or snapshot size (`Rga.toSnapshot`, `Rga.fromSnapshot`, `Rga.compactTombstones`).

## WebSocket contract and connection lifecycle

The server accepts JSON WebSocket messages and validates client messages with the Zod schemas in `packages/protocol/src/{messages,op,parse}.ts`. The transport caps an inbound frame at 1,048,576 bytes (`apps/server/src/server.ts`). A socket can be joined to one document at a time. A successful `leave` clears that binding; a socket close invokes leave if it is still bound. A second join while bound receives `ALREADY_JOINED`. An operation, presence update, or leave before join receives `NOT_JOINED`; a different document ID receives `WRONG_DOC`. Message handlers are launched asynchronously and are **not serialized per socket**, so a rapid message after join can race with completion of room loading and binding.

| Client message | Required content and effect |
| --- | --- |
| `join` | Nonempty `docId` and `replicaId` (each at most 200 characters), nonnegative integer `sinceSeq`. Registers the socket locally and responds with `sync` or `snapshot`. A new socket using the same replica ID replaces/closes the prior socket **on that process**, not across the cluster. |
| `op` | Matching document ID and 1–2,000 validated insert/delete/format operations. Allocates one sequence for the batch and starts apply, fan-out, and persistence. No check ties operation IDs or targets to the joined replica or document history. |
| `presence` | Matching document ID; optional nullable cursor, nullable selection with nonnegative integer endpoints, name up to 100 characters, color up to 32 characters. Updates ephemeral awareness. |
| `leave` | Matching document ID. Removes the local socket mapping and attempts presence removal and leave fan-out. |

An insert has a nonnegative integer ID counter, a nonempty replica ID, nullable origin, string value of at most 4,000 characters, and optional map of marks set to `true`. A delete carries a target ID. A format carries its own ID, target ID, nonempty mark name of at most 100 characters, and `true` or `null`. Validation checks shape and bounds, not causality, supported mark names, duplicate IDs, or whether an operation applies to a known node. Zod object parsing strips unknown keys. The server does not impose a batch byte limit beyond the WebSocket payload cap. Sources: `packages/protocol/src/{messages,op}.ts`, `apps/server/src/server.ts`.

| Server message | Meaning at the wire boundary |
| --- | --- |
| `sync` | Flat operation array after the supplied sequence, with the room's current sequence. It does not carry a sequence per operation. |
| `snapshot` | Entire current room snapshot and its sequence, used when the requested cursor is below the room's coverage floor. |
| `broadcast-op` | Operation batch and allocated sequence, sent to other local sockets and remote processes' local sockets. It is sent before origin persistence completes. |
| `ack` | Sequence and submitted operation IDs, sent to the originating replica after `appendOps` returns. Duplicate IDs may have been skipped by persistence. |
| `presence-update` / `presence-leave` | Ephemeral peer awareness; neither is a durable event. |
| `error` | `INVALID_JSON`, `INVALID_MESSAGE`, `ALREADY_JOINED`, `NOT_JOINED`, `WRONG_DOC`, `INTERNAL_ERROR`, `SEQ_ALLOC_FAILED`, or `PERSIST_FAILED` from the respective transport/manager paths. |

Both HTTP `GET /health` and `GET /api/ws` return `{ok: true}` without checking dependencies. The standalone server has no WebSocket path restriction; `apps/server/api/ws.ts` configures `/api/ws` for upgrades. A configured nonempty `ALLOWED_ORIGINS` list rejects a missing or nonmatching Origin header at upgrade; without it, there is no origin check. The application has no authentication or per-document authorization. A client able to connect and provide a document ID can join and edit it. Origin restriction is a browser-facing admission check, not an identity or access-control system (`apps/server/src/{server,bootstrap}.ts`).

## Edit propagation and acknowledgment

```mermaid
sequenceDiagram
  participant B as Origin browser
  participant S as Server room
  participant X as Redis
  participant R as Remote server room
  participant P as PostgreSQL
  participant O as Other browsers
  B->>S: op batch
  S->>X: allocate batch sequence
  S->>S: apply to local RGA/log
  S-->>O: broadcast-op to local peers
  S->>X: publish to other instances
  X-->>R: deliver to subscriber
  R-->>O: apply and broadcast locally
  S->>P: append batch transaction
  P-->>S: append returns
  S-->>B: ack
```

`RoomManager.applyClientOp` follows that order (`apps/server/src/roomManager.ts`). A sequence allocation failure sends `SEQ_ALLOC_FAILED` to the current socket mapped to the replica and does not apply the batch. After allocation, local apply and broadcast occur before Redis publish and database append. Publish failure is logged and does not stop the append attempt. Append failure is logged and attempts `PERSIST_FAILED`; already delivered copies are not rolled back. There is no server-side retry queue for failed origin appends. A remote manager applies a pub/sub batch, broadcasts it to its local clients, and also attempts a redundant append; failure of that redundant append is logged. Thus `broadcast-op` is **best-effort visibility**, while `ack` indicates only that `appendOps` returned successfully for the batch, subject to duplicate skipping. Neither event promises a cluster-wide commit or delivery to every client.

Redis pub/sub subscribers process raw JSON fan-out envelopes, not messages validated by the shared WebSocket schemas. A process ignores envelopes carrying its own process ID. The Redis bus and manager do not retain messages or replay missed deliveries. Remote pub/sub handlers are asynchronous and not serialized with local operations, joins, or snapshots. Sources: `apps/server/src/{roomManager,pubsub/RedisPubSubBus}.ts`.

## Catch-up, persistence, and snapshots

On first access to a document in a process, `RoomManager.getOrCreateRoom` loads the newest stored snapshot and operations after its sequence, hydrates a room, starts its timer, and subscribes to document and presence channels. A missing `Document` row yields an empty room. The load uses `Document.latestSeq` as the room sequence. Concurrent first accesses are not single-flight; multiple callers can construct and subscribe rooms for one document before a map entry is stable. A failed load or subscription causes join to fail and the transport to attempt `INTERNAL_ERROR` (`apps/server/src/{roomManager,room}.ts`).

The room keeps operation batches since its snapshot coverage floor. A join whose `sinceSeq` is at or above the room's current sequence receives an empty `sync`; one between the floor and current sequence receives all locally logged later operations; one below the floor receives a full `snapshot`. There is no verification that the client's claimed cursor corresponds to its actual local state. A stale room that missed pub/sub traffic may return an incomplete or empty sync. Source: `Room.getOpsSince`, `RoomManager.join`.

PostgreSQL models are `Document` (ID, latest sequence, timestamps), `Operation` (row ID, document, batch sequence, operation ID/type/payload, timestamp), and `Snapshot` (ID, document, sequence, JSON state, timestamp). `Operation` has a unique `(docId, opId)` constraint and an index on `(docId, seq)`; `Snapshot` has an index on `(docId, atSeq)`. There are no foreign keys from operations or snapshots to documents (`packages/database/prisma/schema.prisma` and migrations). `PrismaPersistenceStore.load` selects the latest snapshot by `atSeq` and operations after it, ordered by sequence and row ID (`apps/server/src/persistence/PrismaPersistenceStore.ts`).

`appendOps` commits a `Document` upsert and duplicate-skipping operation insert in one PostgreSQL transaction. `Document.latestSeq` uses the greater of existing and incoming sequence, even if a lower sequence commits later. A successful transaction can include fewer operation rows than submitted, because uniqueness is enforced by operation ID rather than batch. The delete operation has **no independent ID**: `opIdOf` uses its target ID. Therefore an insert and a delete of that node share the persistence key; the delete can be skipped as a duplicate, even though the in-memory RGA applied it. This affects restart recovery and incremental replay, not just duplicate retransmission (`packages/crdt/src/op.ts`, `PrismaPersistenceStore.toRow`).

A room timer defaults to a 10-second interval. Once at least 50 operations have accumulated since its last snapshot, it compacts tombstone payloads in memory, captures a snapshot and sequence, then writes the snapshot and deletes operations through that sequence in one database transaction. Only after the write succeeds does the room raise its coverage floor and discard its covered in-memory log. Snapshot writes do not delete older snapshot rows; retained tombstone nodes and snapshots can continue to grow. The tick also sweeps presence and evicts an empty room after a default five-minute idle period, unsubscribing channels and clearing its timer. These defaults are `RoomManagerOptions`, not environment variables (`apps/server/src/roomManager.ts`).

Snapshot capture, database write, concurrent local/remote apply, and other timer ticks are not protected by a per-room lock. Consequently, the code does not establish an atomic snapshot/history cut or an invariant that every operation deleted through `atSeq` is represented in the captured state. An append that commits after a snapshot deletion may also remain as a row with a sequence at or below the selected snapshot and be ignored on later load. These are possible interleavings derived from the call order, not measured frequencies.

## Sequence and presence coordination

`RedisSeqAllocator` increments `doc:<docId>:seq` to allocate one number per batch. It never initializes that key from `Document.latestSeq` on load. While a Redis key remains intact, `INCR` allocates distinct increasing values; this does **not** imply increasing application or commit order. An allocated-but-unpersisted batch leaves a gap. If the Redis key is lost while PostgreSQL retains history, later allocations can reuse old numbers. `Room.applyOps` assigns the incoming sequence without a monotonicity check, and the client has no gap detector (`apps/server/src/{seq/RedisSeqAllocator,room}.ts`, `apps/web/src/lib/documentClient.ts`).

Presence uses a Redis hash for JSON entries and a sorted set of expiry timestamps. `set` and `remove` update both structures through Redis transactions; a room timer sweeps expired members and fans out leave notices. The default TTL is 30 seconds. There is no Redis key expiry, so data for a room without later sweeps can remain stored. A successful `presence` update is shared with local peers and then published to other instances; publish failure leaves remote peers unaware. Join does not send a roster, despite the manager exposing `listPresence`; peers become visible after subsequent updates. Replacement socket cleanup can remove a newer socket's presence because `leave` always calls `removePresence` even when `Room.leave` ignores the stale socket. Across server processes, replica IDs are not globally exclusive (`apps/server/src/{presence/RedisPresenceStore,roomManager}.ts`).

## Consistency and failure boundaries

| Boundary | Enforced or conditional behavior | Limit |
| --- | --- | --- |
| RGA application | Insert IDs are idempotent within a replica; tombstones and per-mark clocks handle repeated delete/format application. Missing node references are buffered. | Pending dependencies may never arrive; ID uniqueness and operation validity beyond schema are assumed. |
| PostgreSQL append | Document metadata and duplicate-skipping row insertion are transactional. | No transaction with room state, Redis, or browser state; a batch may be acknowledged despite duplicate-skipped operations. |
| Redis sequence | `INCR` atomically advances a per-document key. | No reconciliation to PostgreSQL; sequence order does not serialize processing or delivery. |
| Redis fan-out | Subscribed processes can receive published envelopes. | Ephemeral pub/sub has no application replay or gap recovery; origin does not wait for remote delivery. |
| Browser outbox | Operations remaining in the in-memory outbox are resent after catch-up. IndexedDB stores outbox records and a document snapshot. | Writes/deletes and snapshot updates are separate asynchronous operations, not one transaction; the outbox key collision and cursor advancement can lose replay coverage. |
| Presence | Entries expire according to stored timestamps when read or swept. | Updates/leave notices are advisory; stale UI entries and stored keys are possible. |

The browser updates its `lastAckedSeq` on `sync` and `snapshot` before replayed outbox operations are acknowledged, and on every `ack` without checking whether it is newer than the prior cursor. It persists the current RGA snapshot asynchronously for those messages, but does not persist `broadcast-op` changes. Outbox records are also added and removed asynchronously. A crash, page termination, or out-of-order completion can therefore leave a stored cursor, stored snapshot, and outbox that do not describe one coherent state. The next join may request too little history. The browser's exact state transitions are detailed in [apps/web/README.md](apps/web/README.md). This implementation does not guarantee lossless offline recovery.

`RoomManager.close` clears room timers and its map but does not close injected Redis/Prisma adapters. The standalone entry point logs unhandled rejections and uncaught exceptions but has no signal-driven drain or adapter shutdown. The browser's `dispose` closes its socket and timers but does not cancel an in-flight IndexedDB initialization. These paths provide cleanup only to the extent stated; they do not establish graceful termination (`apps/server/src/{roomManager,index}.ts`, `apps/web/src/lib/documentClient.ts`).

## Security, scale, and trust assumptions

The server checks WebSocket JSON shape and inbound payload size and can restrict the upgrade Origin. There is no authentication, authorization, rate limiting, operation ownership check, or document quota. The `docId` is client supplied and is used in database queries and Redis key/channel names. Quill's toolbar exposes four formatting controls, but the protocol accepts any nonempty mark name within its length bound. Untrusted clients can submit valid-schema operations that buffer indefinitely or increase document/presence workload. No sanitization or business rule prevents this at the server boundary (`apps/server/src/server.ts`, `packages/protocol/src`, `apps/server/src/roomManager.ts`).

RGA position lookup, rendering projection, and snapshot generation traverse the linked node chain, including tombstones; inserts can scan following nodes. Every active room holds its CRDT, post-snapshot log, local sockets, a timer, and two pub/sub subscriptions. Redis adapters use separate publisher, subscriber, presence, and sequence connections per configured server instance. The repository has manual latency and storage benchmarks but no enforced throughput, capacity, latency, or storage bound. Storage pruning removes operation rows through a snapshot sequence; it does not remove earlier snapshots or structural tombstones. Sources: `packages/crdt/src/rga.ts`, `apps/server/src/{room,roomManager,bootstrap}.ts`, `apps/server/scripts`.

## Test evidence and gaps

Tests establish behavior only for their exercised cases. `packages/crdt/test` covers core operations and a 50-run randomized convergence property. `packages/protocol/test` checks message samples and malformed inputs. `apps/server/test` covers real WebSocket flows, catch-up, room replacement/eviction, restart with in-memory persistence, multi-instance behavior with in-memory pub/sub, and adapter behavior. PostgreSQL and Redis integration suites skip when services are unreachable. The offline scenario test drives `RoomManager` and in-memory stores directly; it does not exercise `DocumentClient`, IndexedDB, or a browser reconnect. The Quill delta test file exists at `apps/web/src/lib/deltaToEdits.test.ts`, but `apps/web/vitest.config.ts` includes `src*.test.ts` and does not discover it, causing the root `npm test` command to fail at the web workspace.

There are no tests for cross-process missed pub/sub recovery, concurrent snapshot/append interleavings, Redis counter loss, browser storage transaction ordering, or a production deployment's long-lived WebSocket behavior. The source does not establish whether a particular hosted instance is healthy or which external service settings are in force. These are verification gaps, not claims that the corresponding scenarios always fail.
