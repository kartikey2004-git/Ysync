# YSync web application

This document owns the frontend's implemented behavior. [SYSTEM.md](../../SYSTEM.md) defines the shared protocol, CRDT merge rules, and distributed guarantees; [DEPLOYMENT.md](../../DEPLOYMENT.md) defines runtime configuration and deployment procedures. Paths beginning with `src/` are relative to `apps/web`; paths beginning with `apps/` or `packages/` are repository-relative.

## Page and component boundaries

The Next.js App Router serves a landing page at `/` and a document page at `/doc/[slug]` (`src/app/page.tsx`, `src/app/doc/[slug]/page.tsx`). The landing page's “new” action routes to an eight-character UUID prefix; its join form trims a supplied slug and routes to it if nonempty. Neither action calls the server or reserves a document. The document page passes its slug to `DocEditor`. `DocEditor` obtains a `DocumentClient` through `useDocument`, displays status/errors/presence, and mounts the Quill-based `Editor` through a client-only dynamic import (`src/components/{DocEditor,Editor,PresenceList}.tsx`).

`useDocument` creates a new `DocumentClient` when the slug changes and disposes it on effect cleanup. React reads its external-store snapshot via `useSyncExternalStore`; the hook supplies an empty snapshot before a client exists or during server rendering (`src/lib/useDocument.ts`). There is no global client registry, cross-tab coordination, or shared browser worker. Each mounted document view owns its own socket, timers, RGA, and in-memory outbox. The same document ID in multiple tabs retrieves the same IndexedDB replica record, so those tabs can reuse a replica ID and compete for one server-side room slot.

## Client state and initialization

`DocumentClient` owns the local `Rga`, document ID, replica identity, WebSocket, connection state, last acknowledged sequence, in-memory outbox, remote presence map, timers, and a cached view snapshot (`src/lib/documentClient.ts`). IndexedDB database `ysync` at version 1 has three object stores (`src/lib/db.ts`):

| Store | Key | Content |
| --- | --- | --- |
| `replica` | Document ID | Stable browser-local replica ID, generated name, and color. |
| `documents` | Document ID | RGA node snapshot and `lastAckedSeq`. |
| `outbox` | Document ID plus operation key | Operation and creation timestamp; indexed by document ID. |

Initialization reads or creates the replica, loads the document snapshot, and lists the outbox concurrently. It constructs an RGA from the stored snapshot (or empty state), reapplies loaded outbox operations, publishes a view snapshot, and then connects. IndexedDB failures are not caught in this path; failed initialization can leave the client without a connection. The UI mounts `Editor` once the `DocumentClient` object exists, before that asynchronous initialization completes, and local edits are not gated on readiness. Editing during that window can race with replacement of the initial RGA and loading of outbox state. `dispose` does not cancel an initialization already in progress (`src/lib/{documentClient,useDocument}.ts`, `src/components/DocEditor.tsx`).

## Editor to operation translation

`Editor` initializes Quill with bold, italic, underline, and strike controls, plus remote cursors. It sets Quill contents from `Rga.getContentsForEditor()` and listens only to changes marked as user-originated. It translates Quill deltas into position-based local edits through `deltaToEdits`, applies them optimistically to the RGA, and then queues/sends the resulting operations (`src/components/Editor.tsx`, `src/lib/{deltaToEdits,documentClient}.ts`).

The adapter splits string insertions into JavaScript string iterator elements, emits repeated deletion at one collapsing index, and turns retained ranges with boolean attribute changes into format edits. Insertion keeps only attributes whose value is `true`; formatting interprets `false` or `null` as clearing a mark. Non-string embeds are not represented in the RGA, although the adapter advances its cursor for them. The RGA counts visible nodes, whereas Quill has its own text-position semantics; this limits correctness for multicode-unit characters and values inserted by other protocol clients as multi-character nodes. The adapter's tests exist, but the current Vitest include pattern does not discover them (`src/lib/deltaToEdits.test.ts`, `vitest.config.ts`).

Local operations are applied before attempting network delivery. Each generated operation is placed in the in-memory outbox and written to IndexedDB asynchronously; the client then sends the batch if the socket is open. The IndexedDB writes are not awaited, so a page termination can occur before an operation is durable locally. An invalid local delete index throws from `Rga.localDelete` without an editor-level recovery path. Operations are sent even when the socket has opened but the join response has not arrived; the server may reject such a batch as `NOT_JOINED`. An edit producing more than the protocol's 2,000-operation batch limit is not split by the client. Sources: `src/lib/{documentClient,deltaToEdits}.ts`, `packages/protocol/src/messages.ts`.

On client notifications, `Editor` diffs current Quill content against the RGA projection and applies the difference silently. That prevents remote changes from being converted back into local operations. Selection changes marked as user-originated immediately send cursor/selection presence. Remote cursor ranges are clamped to Quill's current length and keyed by replica ID; a missing selection removes the drawn cursor. The presence list and connection badge are projections of the client snapshot, not independent server queries (`src/components/{Editor,PresenceList}.tsx`).

## Connection and synchronization state

```mermaid
stateDiagram-v2
  [*] --> Initializing
  Initializing --> Connecting: IndexedDB load completes
  Connecting --> Open: WebSocket open
  Open --> Closed: WebSocket close or simulate offline
  Closed --> Connecting: reconnect timer or toggle online
  Open --> Closed: dispose
  Closed --> [*]: disposed
```

The diagram describes transport state, not a server-confirmed join. On WebSocket open, the client labels the connection `open`, sends `join(docId, replicaId, lastAckedSeq)`, and starts an eight-second presence heartbeat. There is no separate joined state. A close stops the heartbeat and schedules reconnect unless the user disposed the client or enabled simulated offline. The delay starts at 500 ms, doubles per attempt, and caps at 10 seconds; an open event resets the attempt count. There is no jitter or maximum attempt count. The simulated-offline button closes the socket and suppresses reconnect; toggling back starts a new connection. Sources: `src/lib/documentClient.ts`, `src/components/DocEditor.tsx`.

| Server message | Local action |
| --- | --- |
| `snapshot` | Replace the RGA with server state, reapply in-memory outbox operations, set the sequence cursor to the message sequence, start an asynchronous IndexedDB document write, flush the outbox. |
| `sync` | Apply received operations to the current RGA, set the cursor, start an asynchronous document write, flush the outbox. |
| `broadcast-op` | Apply operations to the RGA and notify UI listeners. The cursor and IndexedDB document snapshot are not updated. |
| `ack` | Remove listed operation keys from the in-memory outbox, launch IndexedDB deletes, set the cursor to the ack sequence, then launch a document write. |
| `presence-update` / `presence-leave` | Add/replace or remove an entry in the transient remote presence map. |
| `error` | Set `lastError` for display; later success does not clear it. |

Malformed JSON or server messages that fail shared protocol validation are silently ignored. The client does not check that an incoming message's `docId` matches its own before acting. Outbox flushing sends all remaining operations as one `op` batch; it has no chunking or acknowledgement timeout. It retries on a later `sync`/`snapshot`, not periodically while a connection remains open. The server does not send a presence roster on join; entries appear only after peer updates and are not cleared on disconnect/reconnect, so presence can be temporarily missing or stale (`src/lib/documentClient.ts`, `apps/server/src/roomManager.ts`).

An `error` message only updates the displayed error text. In particular, `PERSIST_FAILED` does not trigger an immediate resend; the outbox stays pending until a subsequent catch-up response causes a flush. `SEQ_ALLOC_FAILED` also leaves the outbox pending. The client does not close the socket or schedule recovery in either case (`src/lib/documentClient.ts`).

The cursor, document snapshot, and outbox are stored in separate asynchronous operations without a transaction covering them. A `sync`/`snapshot` can advance the cursor before replayed outbox edits are acknowledged; an out-of-order `ack` can move it backwards. The browser does not persist a `broadcast-op` until a later sync/snapshot/ack causes a document write. These behaviors make local restart and offline recovery best-effort. The operation-key collision for deletes and the server's ordering limits are specified in [SYSTEM.md](../../SYSTEM.md#consistency-and-failure-boundaries).

## Configuration and development

`NEXT_PUBLIC_WS_URL` selects the browser WebSocket endpoint; absent it, `useDocument` uses `ws://localhost:8080`. The standalone server accepts upgrades without a path restriction, while the alternate `api/ws.ts` entry point expects `/api/ws`. Because the variable is read in client code, provide its intended value when building or running the Next.js app. `next.config.ts` requests standalone output and transpiles `@ysync/ui`. The normal `build` script runs `next build`. Source: `package.json`, `next.config.ts`, `src/lib/useDocument.ts`.

Run the frontend from the repository workspace after installing dependencies and building `@ysync/crdt` and `@ysync/protocol` (the packages export their `dist` entry points). Start the backend and its PostgreSQL/Redis dependencies as described in the [root README](../../README.md). `pnpm --filter @ysync/web dev` starts the local Next.js server; use two browser sessions at the same document route to inspect propagation and the simulated-offline path. The frontend `test` script currently exits with no tests found because `vitest.config.ts` includes `src*.test.ts` rather than the nested `src/lib/deltaToEdits.test.ts`. This is a configuration gap in the current source, not evidence that the delta adapter passed or failed its tests.
