import { afterAll, describe, expect, test } from "vitest";
import type { WebSocket } from "ws";
import { Rga } from "@ysync/crdt";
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

const X = { type: "insert" as const, id: { counter: 1, replicaId: "alice" }, originId: null, value: "X" };
const b = { type: "insert" as const, id: { counter: 2, replicaId: "alice" }, originId: { counter: 1, replicaId: "alice" }, value: "b" };
const c = { type: "insert" as const, id: { counter: 3, replicaId: "alice" }, originId: { counter: 2, replicaId: "alice" }, value: "c" };

function textOf(snapshot: Parameters<typeof Rga.fromSnapshot>[0]): string {
  return Rga.fromSnapshot(snapshot, "reader").read();
}

describe.skipIf(!redisAvailable || !postgresAvailable)("snapshot rebuild after an unrecoverable gap (requires live Postgres and Redis)", () => {
  test(
    "a room that can't fill a gap from the op log rebuilds from the snapshot, keeps its socket, and the socket receives the edit",
    async () => {
      const docId = `${KEY_PREFIX}rebuild-${Date.now()}`;

      const busA = new RedisPubSubBus(REDIS_URL);
      const busB = new DroppingPubSubBus(new RedisPubSubBus(REDIS_URL), (raw) => {
        const seq = seqOf(raw);
        return seq !== null && seq <= 3;
      });
      const presenceStores = [0, 1].map(() => new RedisPresenceStore(REDIS_URL, KEY_PREFIX));
      const seqAllocators = [0, 1].map(() => new RedisSeqAllocator(REDIS_URL, KEY_PREFIX));
      const persistenceStores = [0, 1].map(() => new PrismaPersistenceStore(DATABASE_URL));

      const managerA = new RoomManager({
        pubSubBus: busA,
        presenceStore: presenceStores[0]!,
        seqAllocator: seqAllocators[0]!,
        persistenceStore: persistenceStores[0]!,
        sweepIntervalMs: 20,
        snapshotOpThreshold: 3,
      });
      const managerB = new RoomManager({
        pubSubBus: busB,
        presenceStore: presenceStores[1]!,
        seqAllocator: seqAllocators[1]!,
        persistenceStore: persistenceStores[1]!,
        sweepIntervalMs: 60_000,
        snapshotOpThreshold: 1_000_000,
      });

      const checker = createPrismaClient(DATABASE_URL);
      try {
        await managerA.getOrCreateRoom(docId);
        const roomB = await managerB.getOrCreateRoom(docId);

        const client = recordingSocket();
        await managerB.join(docId, "reader", client.socket, 0);

        await managerA.applyClientOp(docId, "alice", [X]);
        await managerA.applyClientOp(docId, "alice", [b]);
        await managerA.applyClientOp(docId, "alice", [c]);
        await waitFor(() => checker.snapshot.findFirst({ where: { docId } }), "A to write its snapshot");
        await waitFor(async () => busB.dropped >= 3, "B to drop the broadcasts for seq 1..3");

        const snapshotRow = await checker.snapshot.findFirst({ where: { docId }, orderBy: { atSeq: "desc" } });
        expect(snapshotRow, "precondition: A wrote a snapshot").not.toBeNull();
        expect(textOf(roomB.snapshot()), "precondition: B's room is missing X before its sweep").not.toContain("X");

        const tickB = (managerB as unknown as { tick(id: string): Promise<void> }).tick.bind(managerB);
        await tickB(docId);

        const roomAfter = await managerB.getOrCreateRoom(docId);
        expect(roomAfter, "the room object is the same one B was serving").toBe(roomB);
        expect(roomAfter.hasSocket("reader"), "the connected socket is still in the room").toBe(true);

        expect(textOf(roomAfter.snapshot()), "B's room after its sweep").toContain("X");
        const snapshotMessages = client.sent
          .map((raw) => JSON.parse(raw) as { type: string; state?: Parameters<typeof Rga.fromSnapshot>[0] })
          .filter((message) => message.type === "snapshot");
        expect(snapshotMessages.length, "the socket received a snapshot message after the rebuild").toBeGreaterThan(0);
        expect(textOf(snapshotMessages.at(-1)!.state!), "the snapshot the socket received").toContain("X");

        for (const store of presenceStores) await store.close();
        for (const allocator of seqAllocators) await allocator.close();
        for (const store of persistenceStores) await store.close();
        await managerA.close();
        await managerB.close();
        await busA.close();
        await busB.close();
      } finally {
        await checker.$disconnect();
      }
    },
    30_000,
  );
});
