import { afterEach, describe, expect, test } from "vitest";
import type { Op, RgaSnapshotNode } from "@ysync/crdt";
import { RoomManager } from "../src/roomManager.js";
import { InMemoryBroker, InMemoryPubSubBus } from "../src/pubsub/InMemoryPubSubBus.js";
import { InMemoryPresenceStore } from "../src/presence/InMemoryPresenceStore.js";
import { InMemorySeqAllocator, InMemorySeqCounter } from "../src/seq/InMemorySeqAllocator.js";
import { InMemoryPersistenceStore } from "../src/persistence/InMemoryPersistenceStore.js";


class HeldSnapshotStore extends InMemoryPersistenceStore {
  writeCalls = 0;
  hold: Promise<void> | null = null;

  override async writeSnapshot(docId: string, atSeq: number, state: RgaSnapshotNode[]): Promise<void> {
    this.writeCalls += 1;
    if (this.hold) await this.hold;
    return super.writeSnapshot(docId, atSeq, state);
  }
}

const docId = "snapshot-in-flight-doc";
const letters = ["a", "b", "c", "d", "e", "f"];

function letterOp(i: number): Op {
  return {
    type: "insert",
    id: { counter: i + 1, replicaId: "alice" },
    originId: i === 0 ? null : { counter: i, replicaId: "alice" },
    value: letters[i]!,
  };
}

const managersToClose: RoomManager[] = [];

afterEach(async () => {
  await Promise.all(managersToClose.splice(0).map((m) => m.close()));
});

async function waitFor(check: () => boolean, what: string, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`timed out waiting for ${what}`);
}

describe("RoomManager snapshot in-flight guard", () => {
  test("two overlapping sweeps write one snapshot; after the first finishes, a later sweep can snapshot again", async () => {
    const store = new HeldSnapshotStore();
    const manager = new RoomManager({
      pubSubBus: new InMemoryPubSubBus(new InMemoryBroker()),
      presenceStore: new InMemoryPresenceStore(),
      seqAllocator: new InMemorySeqAllocator(new InMemorySeqCounter()),
      persistenceStore: store,
      sweepIntervalMs: 60_000,
      idleTimeoutMs: 60_000,
      snapshotOpThreshold: 3,
    });
    managersToClose.push(manager);
    const tick = (manager as unknown as { tick(id: string): Promise<void> }).tick.bind(manager);

    for (let i = 0; i < 3; i++) await manager.applyClientOp(docId, "alice", [letterOp(i)]);

    let release!: () => void;
    store.hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const firstSweep = tick(docId);
    await waitFor(() => store.writeCalls === 1, "the first sweep to start its snapshot write");

    const secondSweep = tick(docId);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(store.writeCalls).toBe(1);

    release();
    await Promise.all([firstSweep, secondSweep]);
    store.hold = null;

    for (let i = 3; i < 6; i++) await manager.applyClientOp(docId, "alice", [letterOp(i)]);
    await tick(docId);
    expect(store.writeCalls).toBe(2);
  });
});
