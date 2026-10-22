import { afterEach, describe, expect, test } from "vitest";
import { Rga, type Op } from "@ysync/crdt";
import { RoomManager } from "../src/roomManager.js";
import { InMemoryBroker, InMemoryPubSubBus } from "../src/pubsub/InMemoryPubSubBus.js";
import { InMemoryPresenceStore } from "../src/presence/InMemoryPresenceStore.js";
import { InMemorySeqAllocator, InMemorySeqCounter } from "../src/seq/InMemorySeqAllocator.js";
import { InMemoryPersistenceStore } from "../src/persistence/InMemoryPersistenceStore.js";


const docId = "gap-fill-doc";

const op1: Op = { type: "insert", id: { counter: 1, replicaId: "alice" }, originId: null, value: "a" };
const op2: Op = { type: "insert", id: { counter: 2, replicaId: "alice" }, originId: { counter: 1, replicaId: "alice" }, value: "b" };
const op3: Op = { type: "insert", id: { counter: 3, replicaId: "alice" }, originId: { counter: 2, replicaId: "alice" }, value: "c" };

const managersToClose: RoomManager[] = [];

afterEach(async () => {
  await Promise.all(managersToClose.splice(0).map((m) => m.close()));
});

function setup() {
  const broker = new InMemoryBroker();
  const seqCounter = new InMemorySeqCounter();
  const persistenceStore = new InMemoryPersistenceStore();
  const managerB = new RoomManager({
    pubSubBus: new InMemoryPubSubBus(broker),
    presenceStore: new InMemoryPresenceStore(),
    seqAllocator: new InMemorySeqAllocator(seqCounter),
    persistenceStore,
    sweepIntervalMs: 60_000,
    idleTimeoutMs: 60_000,
  });
  managersToClose.push(managerB);
  const otherProcess = new InMemoryPubSubBus(broker);

  const deliver = async (seq: number, ops: Op[]) => {
    await otherProcess.publish(`doc:${docId}`, JSON.stringify({ originId: "other-process", seq, ops }));
  };

  return { managerB, persistenceStore, deliver };
}

async function waitFor(check: () => boolean, what: string, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`timed out waiting for ${what}`);
}

function textOf(room: Awaited<ReturnType<RoomManager["getOrCreateRoom"]>>): string {
  return Rga.fromSnapshot(room.snapshot(), "reader").read();
}

describe("RoomManager gap fill (out-of-order remote ops)", () => {
  test("ops 1, 3, 2 arrive out of order and the origin had already persisted all three: B fills seq 2 from persistence and ends with all three applied", async () => {
    const { managerB, persistenceStore, deliver } = setup();
    const room = await managerB.getOrCreateRoom(docId);
    await persistenceStore.appendOps(docId, 1, [op1]);
    await persistenceStore.appendOps(docId, 2, [op2]);
    await persistenceStore.appendOps(docId, 3, [op3]);

    await deliver(1, [op1]);
    await waitFor(() => room.lastAppliedSeq() === 1, "seq 1 to apply");

    await deliver(3, [op3]);
    await waitFor(() => room.lastAppliedSeq() === 3, "seq 3 to apply after filling seq 2");

    await deliver(2, [op2]);
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(room.lastAppliedSeq()).toBe(3);
    expect(textOf(room)).toBe("abc");
  });

  test("ops 1, 3, 2 arrive out of order and persistence doesn't have 2 yet: lastAppliedSeq holds at the gap until 2 arrives, then both are applied", async () => {
    const { managerB, persistenceStore, deliver } = setup();
    const room = await managerB.getOrCreateRoom(docId);
    await persistenceStore.appendOps(docId, 1, [op1]);
    await persistenceStore.appendOps(docId, 3, [op3]);

    await deliver(1, [op1]);
    await waitFor(() => room.lastAppliedSeq() === 1, "seq 1 to apply");

    await deliver(3, [op3]);
    await waitFor(() => room.currentSeq() === 3, "seq 3 to be applied");
    expect(room.lastAppliedSeq()).toBe(1);

    await persistenceStore.appendOps(docId, 2, [op2]);
    await deliver(2, [op2]);
    await waitFor(() => room.lastAppliedSeq() === 3, "seq 2 to close the gap");

    expect(textOf(room)).toBe("abc");
  });
});
