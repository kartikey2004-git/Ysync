# `@ysync/protocol`

This package defines the JSON message shapes exchanged over YSync's WebSocket connection and supplies Zod parsers for untrusted input. It is the shared **shape-validation** boundary: `apps/server/src/server.ts` parses client messages, and `apps/web/src/lib/documentClient.ts` parses server messages. Transport framing, authorization, operation application, and persistence belong to those consumers, not this package. The package's operation schemas mirror [`@ysync/crdt`](../crdt/README.md) types; they are separately defined in `src/op.ts`, with cross-package compatibility checked in tests.

## Public contract

`src/index.ts` exports individual operation, snapshot-node, and message schemas; their inferred TypeScript shapes; `clientMessageSchema` and `serverMessageSchema`; and `parseClientMessage`/`parseServerMessage`. The two parser functions accept `unknown` and return a discriminated `ParseResult`: successful parsed data or a stringified Zod error. They do not throw for schema failures. Zod object parsing strips unrecognized properties by default, including nested object fields, so consumers receive the parsed shape rather than the original object (`src/{index,parse,messages,op,rgaSnapshot}.ts`).

| Message family | Required fields and bounds |
| --- | --- |
| Client `join` | `docId`, `replicaId`: nonempty strings of at most 200 characters; `sinceSeq`: nonnegative integer. |
| Client `op` | `docId` plus 1–2,000 operations. |
| Client `presence` | `docId` plus optional `cursor` (nonnegative integer or `null`), `selection` (nonnegative integer anchor/head or `null`), `name` (at most 100 characters), and `color` (at most 32 characters). |
| Client `leave` | `docId`. |
| Server `sync` / `broadcast-op` | `docId`, nonnegative integer `seq`, and operation array. No array-size bound is declared for these server messages. |
| Server `snapshot` | `docId`, `seq`, and an array of snapshot nodes. The array and snapshot node value have no declared maximum length. |
| Server `ack` | `docId`, `seq`, and an array of operation IDs. |
| Server presence / error | Presence update includes `replicaId` and optional awareness fields; presence leave includes `replicaId`; error includes arbitrary code/message strings. |

Operation IDs require a nonnegative integer counter and a nonempty replica-ID string; the ID's replica string has no maximum length or character restriction in `opIdSchema`. An insert requires its ID, nullable origin, and a string value of at most 4,000 characters; optional attributes are a map whose values must be `true`. A delete requires a target ID. A format operation requires its own ID, target ID, a nonempty mark name of at most 100 characters, and value `true` or `null`. Snapshot nodes require ID, nullable origin, nullable value, and tombstone flag; attributes and per-mark clocks are optional (`src/{op,rgaSnapshot}.ts`).

All message types are selected by a literal `type` discriminator. An invalid discriminator, missing field, wrong primitive type, or exceeded declared bound fails parsing. A `seq` is an integer in JavaScript's numeric domain; the schemas do not require a safe integer or enforce a relationship between a message's sequence and earlier messages.

## What validation does not establish

The schemas do not verify that an operation's ID belongs to the joined socket, that target/origin IDs exist, that insert IDs are unique, that a cursor matches document content, or that a snapshot is causally valid. They do not enforce document-specific authorization, permitted formatting marks, cross-message ordering, or a maximum aggregate document size. A syntactically valid operation can still be buffered forever by the CRDT or collide with an existing operation key. The server enforces a separate WebSocket payload cap and join/doc binding, neither of which is implemented here ([server README](../../apps/server/README.md)).

`parseServerMessage` validates only message shape. The browser's consumer currently does not compare incoming `docId` to its active document ID. Likewise, this package does not validate Redis pub/sub envelopes; those are separate internal JSON payloads handled by `RoomManager`. These distinctions matter when treating successful parsing as a trust boundary (`apps/web/src/lib/documentClient.ts`, `apps/server/src/roomManager.ts`).

## Build and tests

The package exports compiled `dist` files; build `@ysync/crdt` before `pnpm --filter @ysync/protocol build` in the documented workspace build order. The package declares `@ysync/crdt` and `zod` dependencies, though runtime protocol source defines its schemas independently and the CRDT import appears in the protocol tests. `pnpm --filter @ysync/protocol test` runs `test/protocol.test.ts`, covering sample round-trips, malformed inputs, bounds, and CRDT-produced operation compatibility. The tests do not exercise a WebSocket transport, server authorization, or out-of-order delivery. There are no environment variables or infrastructure dependencies in this package.
