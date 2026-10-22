import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { WebSocket } from "ws";
import { RoomManager } from "../src/roomManager.js";
import { InMemoryPubSubBus } from "../src/pubsub/InMemoryPubSubBus.js";
import { InMemoryPresenceStore } from "../src/presence/InMemoryPresenceStore.js";
import { InMemorySeqAllocator } from "../src/seq/InMemorySeqAllocator.js";
import { InMemoryPersistenceStore } from "../src/persistence/InMemoryPersistenceStore.js";
import type { PubSubBus } from "../src/pubsub/PubSubBus.js";

function fakeSocket(): WebSocket {
  return { readyState: 1, OPEN: 1, send: () => {} } as unknown as WebSocket;
}

class FlakyUnsubscribePubSubBus implements PubSubBus {
  private readonly inner = new InMemoryPubSubBus();
  private unsubscribeCalls = 0;

  constructor(private readonly failCount: number) {}

  publish(channel: string, message: string): Promise<void> {
    return this.inner.publish(channel, message);
  }
  subscribe(channel: string, handler: (message: string) => void): Promise<void> {
    return this.inner.subscribe(channel, handler);
  }
  async unsubscribe(channel: string): Promise<void> {
    this.unsubscribeCalls += 1;
    if (this.unsubscribeCalls <= this.failCount) {
      throw new Error("simulated transient Redis unsubscribe failure");
    }
    return this.inner.unsubscribe(channel);
  }
  close(): Promise<void> {
    return this.inner.close();
  }
}

describe("RoomManager idle-eviction retries after a failed unsubscribe", () => {
  let manager: RoomManager | undefined;

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(async () => {
    await manager?.close();
    manager = undefined;
    vi.useRealTimers();
  });

  test("a room is not permanently stuck after one failed eviction attempt", async () => {
    const persistenceStore = new InMemoryPersistenceStore();
    let loadCalls = 0;
    const originalLoad = persistenceStore.load.bind(persistenceStore);
    persistenceStore.load = async (docId: string) => {
      loadCalls += 1;
      return originalLoad(docId);
    };

    const pubSubBus = new FlakyUnsubscribePubSubBus(1);

    manager = new RoomManager({
      pubSubBus,
      presenceStore: new InMemoryPresenceStore(),
      seqAllocator: new InMemorySeqAllocator(),
      persistenceStore,
      sweepIntervalMs: 15,
      idleTimeoutMs: 15,
    });

    await manager.join("doc-1", "alice", fakeSocket());
    expect(loadCalls).toBe(1);
    await manager.leave("doc-1", "alice");

    await vi.advanceTimersByTimeAsync(15);
    await manager.join("doc-1", "bob", fakeSocket());
    expect(loadCalls).toBe(1);
    await manager.leave("doc-1", "bob");

    await vi.advanceTimersByTimeAsync(15);

    await manager.join("doc-1", "carol", fakeSocket());
    expect(loadCalls).toBe(2);
    await manager.leave("doc-1", "carol");
  });
});
