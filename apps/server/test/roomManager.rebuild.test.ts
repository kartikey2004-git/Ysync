import { afterEach, describe, expect, test } from "vitest";
import type { WebSocket } from "ws";
import { Rga, type Op } from "@ysync/crdt";
import { RoomManager } from "../src/roomManager.js";
import type { PubSubBus } from "../src/pubsub/PubSubBus.js";
import { InMemoryBroker, InMemoryPubSubBus } from "../src/pubsub/InMemoryPubSubBus.js";
import { InMemoryPresenceStore } from "../src/presence/InMemoryPresenceStore.js";
import { InMemorySeqAllocator, InMemorySeqCounter } from "../src/seq/InMemorySeqAllocator.js";
import { InMemoryPersistenceStore } from "../src/persistence/InMemoryPersistenceStore.js";


const docId = "rebuild-unit-doc";
const letters = ["X", "b", "c", "d"];

function letterOp(i: number): Op {
  return {
    type: "insert",
    id: { counter: i + 1, replicaId: "alice" },
    originId: i === 0 ? null : { counter: i, replicaId: "alice" },
    value: letters[i]!,
  };
}

class DropFirstThreeBus implements PubSubBus {
  constructor(private readonly inner: PubSubBus) {}

  publish(channel: string, message: string): Promise<void> {
    return this.inner.publish(channel, message);
  }

  subscribe(channel: string, handler: (message: string) => void): Promise<void> {
    return this.inner.subscribe(channel, (raw) => {
      const seq = (JSON.parse(raw) as { seq?: number }).seq;
      if (typeof seq === "number" && seq <= 3) return;
      handler(raw);
    });
  }

  unsubscribe(channel: string): Promise<void> {
    return this.inner.unsubscribe(channel);
  }

  close(): Promise<void> {
    return this.inner.close();
  }
}

function recordingSocket() {
  const sent: string[] = [];
  const socket = {
    readyState: 1,
    OPEN: 1,
    send: (data: string) => {
      sent.push(data);
    },
    close: () => {},
  } as unknown as WebSocket;
  return { socket, sent };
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

describe("RoomManager rebuild after an unrecoverable gap", () => {
  test("the room keeps its socket, the socket receives one snapshot, and a pending op above the new frontier is applied once", async () => {
    const broker = new InMemoryBroker();
    const seqCounter = new InMemorySeqCounter();
    const persistenceStore = new InMemoryPersistenceStore();

    const managerA = new RoomManager({
      pubSubBus: new InMemoryPubSubBus(broker),
      presenceStore: new InMemoryPresenceStore(),
      seqAllocator: new InMemorySeqAllocator(seqCounter),
      persistenceStore,
      sweepIntervalMs: 60_000,
      idleTimeoutMs: 60_000,
      snapshotOpThreshold: 3,
    });
    const managerB = new RoomManager({
      pubSubBus: new DropFirstThreeBus(new InMemoryPubSubBus(broker)),
      presenceStore: new InMemoryPresenceStore(),
      seqAllocator: new InMemorySeqAllocator(seqCounter),
      persistenceStore,
      sweepIntervalMs: 60_000,
      idleTimeoutMs: 60_000,
      snapshotOpThreshold: 1_000_000,
    });
    managersToClose.push(managerA, managerB);

    const tickA = (manager: RoomManager) => (manager as unknown as { tick(id: string): Promise<void> }).tick(docId);

    const roomB = await managerB.getOrCreateRoom(docId);
    const client = recordingSocket();
    await managerB.join(docId, "reader", client.socket, 0);

    for (let i = 0; i < 3; i++) await managerA.applyClientOp(docId, "alice", [letterOp(i)]);
    await tickA(managerA);
    expect(roomB.lastAppliedSeq()).toBe(0);
    expect(client.sent.filter((raw) => JSON.parse(raw).type === "snapshot")).toHaveLength(0);

    await managerA.applyClientOp(docId, "alice", [letterOp(3)]);
    await waitFor(() => roomB.lastAppliedSeq() === 4, "B to rebuild and reach seq 4");

    expect(roomB.hasSocket("reader")).toBe(true);

    expect(Rga.fromSnapshot(roomB.snapshot(), "reader").read()).toBe("Xbcd");

    const snapshotMessages = client.sent
      .map((raw) => JSON.parse(raw) as { type: string; state?: Parameters<typeof Rga.fromSnapshot>[0] })
      .filter((message) => message.type === "snapshot");
    expect(snapshotMessages).toHaveLength(1);
    expect(Rga.fromSnapshot(snapshotMessages[0]!.state!, "reader").read()).toContain("X");

    expect(roomB.getOpsSince(3)).toHaveLength(1);
  });
});
