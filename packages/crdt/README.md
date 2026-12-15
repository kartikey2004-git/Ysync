# `@ysync/crdt`

This package owns the replicated document model: operation IDs, insert/delete/format operations, the in-memory sequence, and its snapshot representation. It has no database, network, or browser-storage dependency. The browser applies local and received operations through `Rga`; the server uses the same implementation for active rooms and snapshot hydration. See [SYSTEM.md](../../SYSTEM.md#document-semantics) for the distributed consequences of these rules.

## Public surface

The package root (`src/index.ts`) exports `Rga`; operation/ID helpers `compareOpId`, `opIdEquals`, `opIdToString`, `opIdFromString`, `opIdOf`, and `opIdKeyOf`; and types for IDs, operations, nodes, formatting, snapshots, and editor delta runs. `Op` is the union of insert, delete, and format operations. `FormatOp` is defined in `src/op.ts` and appears through the `Op` union, but is not re-exported as a named type from the package root. The npm export resolves to compiled `dist/index.js` and `dist/index.d.ts`, so consuming applications need the package build output (`package.json`).

| `Rga` capability | Input and observable result |
| --- | --- |
| `localInsert(index, value, attrs?)` | Creates a replica-local insert ID, anchors after the visible node at `index - 1` (or at the head), integrates the node, and returns the operation for transport. It does not reject an out-of-range insertion index. |
| `localDelete(index)` | Tombstones the visible node at the index and returns a delete targeting that node ID. Throws when no node is found. A delete has no separate operation ID. |
| `localFormat(startIndex, length, patch)` | Creates one format operation for each visited node/mark pair; a truthy patch value sets the mark and `null`/`false` clears it. Stops when no more visible nodes exist. |
| `apply` / `applyAll` | Integrates received operations, buffering references to unknown nodes. No return value distinguishes applied, duplicate, or buffered work. |
| `read` / `getContentsForEditor` | Returns visible plain text, or grouped attributed text runs with a terminal newline for Quill. Neither includes tombstone payload in visible output. |
| `toSnapshot` / `fromSnapshot` | Serializes and restores the linked node order, origins, tombstones, attributes, and per-mark format clocks. The caller supplies the replica ID for restored local edits. |
| `compactTombstones` | Clears deleted nodes' value and format metadata, while retaining structural IDs and links. It does not remove nodes or cap snapshot size. |

These contracts are implemented in `src/rga.ts`. `FormatMark` is a map of mark names to `true`; `FormatPatch` accepts `true`, `null`, or `false` (`src/node.ts`). This package does not choose supported mark names. The editor currently exposes four marks, while the protocol accepts arbitrary nonempty mark names within its schema bound.

## Ordering, dependencies, and convergence scope

An inserted node records an `originId` corresponding to the node after which it was created. The integration scan uses `compareOpId` to place competing nodes. IDs compare by numeric counter and then lexicographic replica ID (`src/opId.ts`, `src/rga.ts`). Local insert and format operations advance the replica counter; received insert/format IDs and snapshot clocks can raise that counter. A local delete does not allocate a new ID. For one target node and mark, the highest format-operation ID wins; a later-arriving lower ID cannot overwrite it.

An insert with an unknown origin, or a delete/format with an unknown target, is held in the `pending` map keyed by the missing node ID. When the referenced insert arrives, buffered operations are retried. There is no timeout, persistence, capacity limit, or signal to the caller that an operation remains pending. Reapplying an existing insert ID is ignored, and tombstoning an already tombstoned node is harmless. These are local application properties, not a guarantee that every submitted operation reaches every replica or durable storage.

The implementation assumes IDs identify distinct logical inserts and format decisions. It does not verify that a remote operation's replica ID is genuine or that an insert value represents one editor position. Visible positions count nodes, not UTF-16 code units or Unicode code points. Since the protocol permits multi-character insert values and the browser translates Quill positions separately, integration code must not assume those units always match (`src/rga.ts`, `apps/web/src/lib/deltaToEdits.ts`).

`opIdToString` uses a `counter@replicaId` representation; `opIdFromString` splits at the **last** `@` and does not validate malformed input. A replica ID containing `@` can therefore make the reconstructed counter invalid. The protocol schema only requires a nonempty replica-ID string; it does not exclude `@` (`src/opId.ts`, `packages/protocol/src/op.ts`). This matters for persistence because the server stores operation IDs and references in serialized form.

`opIdOf`/`opIdKeyOf` use an insert or format operation's own ID, but a delete's **target** ID. Therefore a delete and the insert it removes share a key. This is acceptable for addressing the node in `Rga`, but it is not a unique event key for the browser outbox or the server's `(docId, opId)` persistence constraint. The resulting replay limitation is documented in [SYSTEM.md](../../SYSTEM.md#catch-up-persistence-and-snapshots); it is not repaired in this package.

## Snapshot and performance properties

Snapshots are ordered arrays of all nodes, including tombstones. `fromSnapshot` trusts the supplied order and IDs rather than revalidating CRDT causality; it rebuilds the linked sequence and maximum local counter from node IDs and format clocks. `compactTombstones` keeps the identity and origin graph needed by later inserts, so repeated edits can grow the node chain even when visible text stays small (`src/rga.ts`).

Position lookup, text rendering, editor projection, and snapshot creation traverse the linked chain; insertion can scan following nodes to find its place. The package has no index for constant-time positions, no garbage collection of structural tombstones, and no limit on buffered missing dependencies. Do not infer a storage or latency bound from the fact that tombstone payloads are compacted.

## Build and verification

From the repository root, `pnpm --filter @ysync/crdt build` compiles the public entry point and `pnpm --filter @ysync/crdt test` runs Vitest. `test/rga.test.ts` covers local/remote operations, buffering, formatting conflicts, snapshot restoration, and compaction. `test/convergence.property.test.ts` runs 50 randomized three-replica histories of inserts/deletes under different delivery orders. The tests support those scenarios; they are not a proof for arbitrary histories, malformed snapshots, or failures across the browser/server/storage boundaries. The package has no runtime environment variables or external services.
