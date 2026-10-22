import { afterEach, describe, expect, test } from "vitest";
import type { WebSocket } from "ws";
import { opIdKeyOf, type Op } from "@ysync/crdt";
import { RoomManager } from "../src/roomManager.js";
import { InMemoryBroker, InMemoryPubSubBus } from "../src/pubsub/InMemoryPubSubBus.js";
import { InMemoryPresenceStore } from "../src/presence/InMemoryPresenceStore.js";
import { InMemorySeqAllocator, InMemorySeqCounter } from "../src/seq/InMemorySeqAllocator.js";
import { InMemoryPersistenceStore } from "../src/persistence/InMemoryPersistenceStore.js";
import { InMemoryPendingOpStore } from "../src/pending/PendingOpStore.js";


const docId = "persist-retry-unit-doc";

function insert(counter: number, replicaId: string, value: string): Op {
  return { type: "insert", id: { counter, replicaId }, originId: null, value };
}

function recordingSocket() {
  const sent: Array<Record<string, unknown>> = [];
  const socket = {
    readyState: 1,
    OPEN: 1,
    send: (data: string) => {
      sent.push(JSON.parse(data) as Record<string, unknown>);
    },
    close: () => {},
  } as unknown as WebSocket;
  return { socket, sent };
}

const managersToClose: RoomManager[] = [];

afterEach(async () => {
  await Promise.all(managersToClose.splice(0).map((m) => m.close()));
});

function setup() {
  const pendingOps = new InMemoryPendingOpStore();
  const persistenceStore = new InMemoryPersistenceStore();
  const manager = new RoomManager({
    pubSubBus: new InMemoryPubSubBus(new InMemoryBroker()),
    presenceStore: new InMemoryPresenceStore(),
    seqAllocator: new InMemorySeqAllocator(new InMemorySeqCounter()),
    persistenceStore,
    pendingOps,
    sweepIntervalMs: 60_000,
    idleTimeoutMs: 60_000,
  });
  managersToClose.push(manager);
  return { manager, pendingOps, persistenceStore };
}

describe("RoomManager resend checks against the seq record", () => {
  test("a resend with a matching opId at a held seq is accepted and acked at that seq", async () => {
    const { manager, pendingOps, persistenceStore } = setup();
    const { socket, sent } = recordingSocket();
    await manager.join(docId, "alice", socket, 0);

    const edit = insert(1, "alice", "X");
    await pendingOps.record(docId, 1, [{ counter: 1, replicaId: "alice" }]);

    await manager.applyClientOp(docId, "alice", [edit], 1);

    expect(sent.filter((m) => m.type === "error")).toHaveLength(0);
    expect(sent.find((m) => m.type === "ack")).toMatchObject({ seq: 1 });
    const batches = await persistenceStore.loadOpsRange(docId, 1, 1);
    expect(batches.flatMap((b) => b.ops.map(opIdKeyOf))).toEqual([opIdKeyOf(edit)]);
    expect(await pendingOps.get(docId, 1)).toBeNull();
  });

  test("a resend with a different opId at the same seq is rejected with SEQ_CONFLICT, and nothing is stored", async () => {
    const { manager, pendingOps, persistenceStore } = setup();
    const { socket, sent } = recordingSocket();
    await manager.join(docId, "bob", socket, 0);

    await pendingOps.record(docId, 2, [{ counter: 1, replicaId: "alice" }]);

    const bobEdit = insert(1, "bob", "Y");
    await manager.applyClientOp(docId, "bob", [bobEdit], 2);

    const error = sent.find((m) => m.type === "error");
    expect(error).toMatchObject({ code: "SEQ_CONFLICT", seq: 2, opIds: [{ counter: 1, replicaId: "bob" }] });
    expect(sent.find((m) => m.type === "ack")).toBeUndefined();
    expect(await persistenceStore.loadOpsRange(docId, 2, 2)).toEqual([]);
  });
});
