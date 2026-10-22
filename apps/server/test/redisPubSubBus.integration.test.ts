import { afterAll, describe, expect, test } from "vitest";
import { Redis } from "ioredis";
import { RedisPubSubBus } from "../src/pubsub/RedisPubSubBus.js";
import { RedisPresenceStore } from "../src/presence/RedisPresenceStore.js";
import { RedisSeqAllocator } from "../src/seq/RedisSeqAllocator.js";

const REDIS_URL = process.env.REDIS_URL ?? "redis://127.0.0.1:6379";
const KEY_PREFIX = "ysync:test:";
const STRICT = process.env.RUN_INTEGRATION === "1";

async function isRedisReachable(url: string): Promise<boolean> {
  const client = new Redis(url, { lazyConnect: true, retryStrategy: () => null, connectTimeout: 500 });
  client.on("error", () => {});
  try {
    await client.connect();
    await client.quit();
    return true;
  } catch {
    client.disconnect();
    return false;
  }
}

const redisAvailable = await isRedisReachable(REDIS_URL);
if (STRICT && !redisAvailable) {
  throw new Error(
    `RUN_INTEGRATION=1 but Redis is not reachable at REDIS_URL=${REDIS_URL}. ` +
      `Start the test services with "docker compose -f docker-compose.test.yml up -d" ` +
      `or point REDIS_URL at a running Redis.`,
  );
}

async function deleteTestKeys(url: string): Promise<number> {
  const client = new Redis(url);
  let deleted = 0;
  try {
    const stream = client.scanStream({ match: `${KEY_PREFIX}*`, count: 500 }) as AsyncIterable<string[]>;
    for await (const keys of stream) {
      if (keys.length > 0) deleted += await client.del(...keys);
    }
  } finally {
    await client.quit();
  }
  return deleted;
}

async function wait(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

afterAll(async () => {
  if (!redisAvailable) return;
  await deleteTestKeys(REDIS_URL);
});

describe.skipIf(!redisAvailable)("Redis-backed adapters (requires a live Redis at REDIS_URL)", () => {
  test("RedisPubSubBus delivers a publish to an independently-subscribed connection", async () => {
    const publisher = new RedisPubSubBus(REDIS_URL);
    const subscriber = new RedisPubSubBus(REDIS_URL);
    const channel = `test:pubsub:${Date.now()}`;

    let resolveReceived!: (value: string) => void;
    const received = new Promise<string>((resolve) => {
      resolveReceived = resolve;
    });
    await subscriber.subscribe(channel, (message) => resolveReceived(message));
    await publisher.publish(channel, "hello");

    expect(await received).toBe("hello");

    await publisher.close();
    await subscriber.close();
  });

  test("RedisPubSubBus stops delivering after unsubscribe", async () => {
    const publisher = new RedisPubSubBus(REDIS_URL);
    const subscriber = new RedisPubSubBus(REDIS_URL);
    const channel = `test:pubsub:${Date.now()}`;
    const messages: string[] = [];

    let resolveFirst!: () => void;
    const firstReceived = new Promise<void>((resolve) => {
      resolveFirst = resolve;
    });
    await subscriber.subscribe(channel, (message) => {
      messages.push(message);
      resolveFirst();
    });
    await publisher.publish(channel, "first");
    await firstReceived;

    await subscriber.unsubscribe(channel);
    await publisher.publish(channel, "second");
    await wait(200);

    expect(messages).toEqual(["first"]);

    await publisher.close();
    await subscriber.close();
  });

  test("RedisPresenceStore set/list/sweep round-trips through real Redis", async () => {
    const store = new RedisPresenceStore(REDIS_URL, KEY_PREFIX);
    const docId = `test:doc:${Date.now()}`;

    await store.set(docId, { replicaId: "alice", cursor: 3 }, 10_000);
    expect(await store.list(docId)).toEqual([{ replicaId: "alice", cursor: 3 }]);

    await store.set(docId, { replicaId: "bob", cursor: 1 }, 10);
    await wait(50);
    const expired = await store.sweep(docId);
    expect(expired).toEqual(["bob"]);
    expect(await store.list(docId)).toEqual([{ replicaId: "alice", cursor: 3 }]);

    await store.remove(docId, "alice");
    expect(await store.list(docId)).toEqual([]);

    await store.close();
  });

  test("RedisSeqAllocator increments monotonically and is shared across instances", async () => {
    const allocatorA = new RedisSeqAllocator(REDIS_URL, KEY_PREFIX);
    const allocatorB = new RedisSeqAllocator(REDIS_URL, KEY_PREFIX);
    const docId = `test:seq:${Date.now()}`;

    expect(await allocatorA.next(docId)).toBe(1);
    expect(await allocatorB.next(docId)).toBe(2);
    expect(await allocatorA.next(docId)).toBe(3);
    expect(await allocatorB.current(docId)).toBe(3);

    await allocatorA.close();
    await allocatorB.close();
  });
});
