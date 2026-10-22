import { afterAll, describe, expect, test } from "vitest";
import type { WebSocket } from "ws";
import { Rga, type Op, type RgaSnapshotNode } from "@ysync/crdt";
import { createPrismaClient } from "@ysync/database";
import { Redis } from "ioredis";
import { RoomManager } from "../src/roomManager.js";
import { RedisPubSubBus } from "../src/pubsub/RedisPubSubBus.js";
import type { PubSubBus } from "../src/pubsub/PubSubBus.js";
import { RedisPresenceStore } from "../src/presence/RedisPresenceStore.js";
import { RedisSeqAllocator } from "../src/seq/RedisSeqAllocator.js";
import { PrismaPersistenceStore } from "../src/persistence/PrismaPersistenceStore.js";

const REDIS_URL = process.env.REDIS_URL ?? "redis://127.0.0.1:6379";
const DATABASE_URL = process.env.DATABASE_URL ?? "postgresql://postgres:postgres@localhost:5432/ysync";
const KEY_PREFIX = "ysync:test:";
const STRICT = process.env.RUN_INTEGRATION === "1";

const EDIT_SEQ = 1;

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

async function isPostgresReachable(url: string): Promise<boolean> {
  const prisma = createPrismaClient(url);
  try {
    await prisma.$queryRaw`SELECT 1`;
    return true;
  } catch {
    return false;
  } finally {
    await prisma.$disconnect();
  }
}

if (STRICT) {
  const dbName = new URL(DATABASE_URL).pathname.replace(/^\//, "");
  if (!dbName.endsWith("_test")) {
    throw new Error(
      `RUN_INTEGRATION=1 requires a dedicated test database, but DATABASE_URL=${DATABASE_URL} ` +
        `points at database "${dbName}". Use a database whose name ends in "_test" (see .env.example).`,
    );
  }
}

const redisAvailable = await isRedisReachable(REDIS_URL);
const postgresAvailable = await isPostgresReachable(DATABASE_URL);
if (STRICT && !redisAvailable) {
  throw new Error(
    `RUN_INTEGRATION=1 but Redis is not reachable at REDIS_URL=${REDIS_URL}. ` +
      `Start the test services with "docker compose -f docker-compose.test.yml up -d" or point REDIS_URL at a running Redis.`,
  );
}
if (STRICT && !postgresAvailable) {
  throw new Error(
    `RUN_INTEGRATION=1 but Postgres is not reachable at DATABASE_URL=${DATABASE_URL}. ` +
      `Start the test services with "docker compose -f docker-compose.test.yml up -d" and apply migrations.`,
  );
}

class DroppingPubSubBus implements PubSubBus {
  dropped = 0;

  constructor(
    private readonly inner: PubSubBus,
    private readonly shouldDrop: (raw: string) => boolean,
  ) {}

  publish(channel: string, message: string): Promise<void> {
    return this.inner.publish(channel, message);
  }

  subscribe(channel: string, handler: (message: string) => void): Promise<void> {
    return this.inner.subscribe(channel, (raw) => {
      if (this.shouldDrop(raw)) {
        this.dropped += 1;
        return;
      }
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

function seqOf(raw: string): number | null {
  try {
    const parsed = JSON.parse(raw) as { seq?: unknown };
    return typeof parsed.seq === "number" ? parsed.seq : null;
  } catch {
    return null;
  }
}

function fakeSocket(): WebSocket {
  return { readyState: 1, OPEN: 1, send: () => {} } as unknown as WebSocket;
}

async function waitFor<T>(check: () => Promise<T | null | undefined | false>, what: string, timeoutMs = 5000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`timed out after ${timeoutMs}ms waiting for ${what}`);
}

const cleanupClient = createPrismaClient(DATABASE_URL);

async function deleteTestKeys(): Promise<void> {
  const client = new Redis(REDIS_URL);
  try {
    const stream = client.scanStream({ match: `${KEY_PREFIX}*`, count: 500 }) as AsyncIterable<string[]>;
    for await (const keys of stream) {
      if (keys.length > 0) await client.del(...keys);
    }
  } finally {
    await client.quit();
  }
}

afterAll(async () => {
  try {
    if (postgresAvailable) {
      const where = { docId: { startsWith: KEY_PREFIX } };
      await cleanupClient.operation.deleteMany({ where });
      await cleanupClient.snapshot.deleteMany({ where });
      await cleanupClient.document.deleteMany({ where: { id: { startsWith: KEY_PREFIX } } });
    }
    if (redisAvailable) await deleteTestKeys();
  } finally {
    await cleanupClient.$disconnect();
  }
});

describe.skipIf(!redisAvailable || !postgresAvailable)("snapshot data loss (requires live Postgres and Redis)", () => {
  test(
    "an edit persisted by A is deleted by B's snapshot after B missed its broadcast, and a fresh join can't see it",
    async () => {
      const docId = `${KEY_PREFIX}snapshot-loss-${Date.now()}`;

      const busA = new RedisPubSubBus(REDIS_URL);
      const busB = new DroppingPubSubBus(new RedisPubSubBus(REDIS_URL), (raw) => seqOf(raw) === EDIT_SEQ);
      const busC = new RedisPubSubBus(REDIS_URL);
      const presenceStores = [0, 1, 2].map(() => new RedisPresenceStore(REDIS_URL, KEY_PREFIX));
      const seqAllocators = [0, 1, 2].map(() => new RedisSeqAllocator(REDIS_URL, KEY_PREFIX));
      const persistenceStores = [0, 1, 2].map(() => new PrismaPersistenceStore(DATABASE_URL));

      const managerA = new RoomManager({
        pubSubBus: busA,
        presenceStore: presenceStores[0]!,
        seqAllocator: seqAllocators[0]!,
        persistenceStore: persistenceStores[0]!,
        sweepIntervalMs: 20,
        snapshotOpThreshold: 1_000_000,
      });
      const managerB = new RoomManager({
        pubSubBus: busB,
        presenceStore: presenceStores[1]!,
        seqAllocator: seqAllocators[1]!,
        persistenceStore: persistenceStores[1]!,
        sweepIntervalMs: 20,
        snapshotOpThreshold: 3,
      });
      const managerC = new RoomManager({
        pubSubBus: busC,
        presenceStore: presenceStores[2]!,
        seqAllocator: seqAllocators[2]!,
        persistenceStore: persistenceStores[2]!,
      });

      const checker = createPrismaClient(DATABASE_URL);
      try {
        await managerA.getOrCreateRoom(docId);
        await managerB.getOrCreateRoom(docId);

        const edit: Op = { type: "insert", id: { counter: 1, replicaId: "alice" }, originId: null, value: "X" };
        await managerA.applyClientOp(docId, "alice", [edit]);

        await waitFor(async () => busB.dropped >= 1, "B's subscriber to receive and drop the seq=1 broadcast");

        const rowBefore = await checker.operation.findFirst({ where: { docId, seq: EDIT_SEQ } });
        expect(rowBefore, `precondition: Operation row seq=${EDIT_SEQ} should exist after A's append`).not.toBeNull();

        const bOps: Op[] = [
          { type: "insert", id: { counter: 1, replicaId: "bob" }, originId: null, value: "b" },
          { type: "insert", id: { counter: 2, replicaId: "bob" }, originId: { counter: 1, replicaId: "bob" }, value: "c" },
          { type: "insert", id: { counter: 3, replicaId: "bob" }, originId: { counter: 2, replicaId: "bob" }, value: "d" },
        ];
        for (const op of bOps) {
          await managerB.applyClientOp(docId, "bob", [op]);
        }

        const snapshot = await waitFor<{ atSeq: number; state: unknown }>(
          () => checker.snapshot.findFirst({ where: { docId }, orderBy: { atSeq: "desc" } }),
          "B to write a snapshot",
        );
        const rowAfter = await checker.operation.findFirst({ where: { docId, seq: EDIT_SEQ } });

        const joined = await managerC.join(docId, "reader", fakeSocket(), 0);
        const readerRga = joined.kind === "snapshot" ? Rga.fromSnapshot(joined.state, "reader") : new Rga("reader");
        if (joined.kind === "sync") readerRga.applyAll(joined.ops);
        const text = readerRga.read();

        const snapshotText = Rga.fromSnapshot(snapshot.state as unknown as RgaSnapshotNode[], "auditor").read();
        const editSurvives = rowAfter !== null || snapshotText.includes("X");
        expect.soft(
          editSurvives,
          `DATA LOSS: Operation row seq=${EDIT_SEQ} (insert "X" by alice, persisted by A) is ${rowAfter ? "present" : "deleted"} ` +
            `and the snapshot at atSeq=${snapshot.atSeq} reads ${JSON.stringify(snapshotText)}, so the edit exists in neither`,
        ).toBe(true);

        expect.soft(
          text,
          `USER-VISIBLE: a fresh join reads the document as ${JSON.stringify(text)}; the edit "X" from seq=${EDIT_SEQ} is missing`,
        ).toContain("X");
      } finally {
        await checker.$disconnect();
        await managerA.close();
        await managerB.close();
        await managerC.close();
        await busA.close();
        await busB.close();
        await busC.close();
        for (const store of presenceStores) await store.close();
        for (const allocator of seqAllocators) await allocator.close();
        for (const store of persistenceStores) await store.close();
      }
    },
    30_000,
  );
});
