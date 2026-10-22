import { afterAll, describe, expect, test, vi } from "vitest";
import { WebSocket } from "ws";
import type { AddressInfo } from "node:net";
import { opIdKeyOf, Rga, type Op } from "@ysync/crdt";
import type { ServerMessage } from "@ysync/protocol";
import { createPrismaClient } from "@ysync/database";
import { Redis } from "ioredis";
import { createServer, type CreateServerOptions } from "../src/server.js";
import type { RoomManager } from "../src/roomManager.js";
import { InMemoryPubSubBus } from "../src/pubsub/InMemoryPubSubBus.js";
import { RedisPresenceStore } from "../src/presence/RedisPresenceStore.js";
import { RedisSeqAllocator } from "../src/seq/RedisSeqAllocator.js";
import { PrismaPersistenceStore } from "../src/persistence/PrismaPersistenceStore.js";
import { logger } from "../src/logger.js";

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

const EDIT: Op = { type: "insert", id: { counter: 1, replicaId: "alice" }, originId: null, value: "X" };
const EDIT_KEY = opIdKeyOf(EDIT);

class FlakyPrismaStore extends PrismaPersistenceStore {
  constructor(
    url: string,
    private readonly failures: { n: number },
  ) {
    super(url);
  }

  override async appendOps(docId: string, seq: number, ops: Op[]): Promise<void> {
    if (this.failures.n > 0 && ops.some((op) => opIdKeyOf(op) === EDIT_KEY)) {
      this.failures.n -= 1;
      throw new Error("injected persist failure");
    }
    return super.appendOps(docId, seq, ops);
  }
}

class TestClient {
  readonly received: ServerMessage[] = [];

  private constructor(readonly socket: WebSocket) {
    socket.on("message", (raw) => this.received.push(JSON.parse(raw.toString()) as ServerMessage));
  }

  static connect(url: string): Promise<TestClient> {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(url);
      socket.once("open", () => resolve(new TestClient(socket)));
      socket.once("error", reject);
    });
  }

  send(message: unknown): void {
    this.socket.send(JSON.stringify(message));
  }

  async next(predicate: (message: ServerMessage) => boolean, what: string, timeoutMs = 3000): Promise<ServerMessage> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const match = this.received.find(predicate);
      if (match) return match;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`timed out after ${timeoutMs}ms waiting for ${what}`);
  }

  close(): void {
    this.socket.close();
  }
}

interface RunningServer {
  url: string;
  roomManager: RoomManager;
  close(): Promise<void>;
}

async function startServer(options: { failures: { n: number }; pendingOps?: unknown }): Promise<RunningServer> {
  const presenceStore = new RedisPresenceStore(REDIS_URL, KEY_PREFIX);
  const seqAllocator = new RedisSeqAllocator(REDIS_URL, KEY_PREFIX);
  const persistenceStore = new FlakyPrismaStore(DATABASE_URL, options.failures);
  const server = createServer({
    pubSubBus: new InMemoryPubSubBus(),
    presenceStore,
    seqAllocator,
    persistenceStore,
    sweepIntervalMs: 60_000,
    idleTimeoutMs: 60_000,
    ...(options.pendingOps ? { pendingOps: options.pendingOps } : {}),
  } as CreateServerOptions);
  await new Promise<void>((resolve) => server.httpServer.listen(0, resolve));
  const { port } = server.httpServer.address() as AddressInfo;
  return {
    url: `ws://127.0.0.1:${port}`,
    roomManager: server.roomManager,
    async close() {
      await server.roomManager.close();
      await new Promise<void>((resolve) => server.wss.close(() => resolve()));
      await new Promise<void>((resolve) => server.httpServer.close(() => resolve()));
      await presenceStore.close();
      await seqAllocator.close();
      await persistenceStore.close();
    },
  };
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

describe.skipIf(!redisAvailable || !postgresAvailable)("persist-failure retry (requires live Postgres and Redis)", () => {
  test(
    "after PERSIST_FAILED, a resend with the reported seq stores the op at that seq, with no hole and one row",
    async () => {
      const docId = `${KEY_PREFIX}persist-retry-${Date.now()}`;
      const failures = { n: 1 };
      const server = await startServer({ failures });
      const outbox = new Map<string, { op: Op; seq?: number }>();
      const checker = createPrismaClient(DATABASE_URL);
      try {
        const client = await TestClient.connect(server.url);
        client.send({ type: "join", docId, replicaId: "alice", sinceSeq: 0 });
        await client.next((m) => m.type === "snapshot" || m.type === "sync", "the join reply");

        outbox.set(EDIT_KEY, { op: EDIT });
        client.send({ type: "op", docId, ops: [EDIT] });

        const failure = await client.next((m) => m.type === "error" && m.code === "PERSIST_FAILED", "PERSIST_FAILED");
        expect(failure).toMatchObject({ seq: 1, opIds: [{ counter: 1, replicaId: "alice" }] });

        outbox.get(EDIT_KEY)!.seq = (failure as { seq: number }).seq;
        expect(outbox.has(EDIT_KEY)).toBe(true);

        client.send({ type: "op", docId, ops: [EDIT], seq: outbox.get(EDIT_KEY)!.seq });
        const ack = await client.next((m) => m.type === "ack", "the ack for the resend");
        expect(ack).toMatchObject({ seq: 1 });
        outbox.delete(EDIT_KEY);

        const rows: { seq: number }[] = await checker.operation.findMany({ where: { docId, opId: EDIT_KEY } });
        expect(rows.map((row) => row.seq)).toEqual([1]);
        const rowsAtSeq1 = await checker.operation.count({ where: { docId, seq: 1 } });
        expect(rowsAtSeq1, "rows held at seq 1 after the retry (0 means a hole)").toBeGreaterThan(0);

        client.close();
        await server.close();
        const restarted = await startServer({ failures: { n: 0 } });
        try {
          const reader = await TestClient.connect(restarted.url);
          reader.send({ type: "join", docId, replicaId: "reader", sinceSeq: 0 });
          const reply = (await reader.next((m) => m.type === "snapshot" || m.type === "sync", "the fresh join")) as
            | { type: "sync"; ops: Op[] }
            | { type: "snapshot"; state: Parameters<typeof Rga.fromSnapshot>[0] };
          reader.close();
          const readerRga = reply.type === "sync" ? new Rga("reader") : Rga.fromSnapshot(reply.state, "reader");
          if (reply.type === "sync") readerRga.applyAll(reply.ops);
          expect(readerRga.read()).toContain("X");
        } finally {
          await restarted.close();
        }
      } finally {
        await checker.$disconnect();
      }
    },
    30_000,
  );

  test(
    "a server restart between seq allocation and persist: the resend at the original seq is accepted, the hole is filled, and the catch-up warning does not repeat",
    async () => {
      const docId = `${KEY_PREFIX}persist-restart-${Date.now()}`;
      const { RedisPendingOpStore } = await import("../src/pending/RedisPendingOpStore.js");
      const failures = { n: 1 };
      const outbox = new Map<string, { op: Op; seq?: number }>();
      const checker = createPrismaClient(DATABASE_URL);
      const pendingOps = new RedisPendingOpStore(REDIS_URL, KEY_PREFIX);
      let restarted: RunningServer | undefined;
      try {
        const first = await startServer({ failures, pendingOps });
        const client1 = await TestClient.connect(first.url);
        client1.send({ type: "join", docId, replicaId: "alice", sinceSeq: 0 });
        await client1.next((m) => m.type === "snapshot" || m.type === "sync", "the first join reply");
        outbox.set(EDIT_KEY, { op: EDIT });
        client1.send({ type: "op", docId, ops: [EDIT] });
        const failure = await client1.next((m) => m.type === "error" && m.code === "PERSIST_FAILED", "PERSIST_FAILED");
        expect(failure).toMatchObject({ seq: 1 });
        outbox.get(EDIT_KEY)!.seq = (failure as { seq: number }).seq;
        client1.close();
        await first.close();

        const warnSpy = vi.spyOn(logger, "warn");
        restarted = await startServer({ failures: { n: 0 }, pendingOps });
        const client2 = await TestClient.connect(restarted.url);
        client2.send({ type: "join", docId, replicaId: "alice", sinceSeq: 0 });
        await client2.next((m) => m.type === "snapshot" || m.type === "sync", "the join reply after restart");

        client2.send({ type: "op", docId, ops: [EDIT], seq: outbox.get(EDIT_KEY)!.seq });

        const ack = await client2.next((m) => m.type === "ack", "the ack for the resend after restart");
        expect(ack).toMatchObject({ seq: 1 });
        outbox.delete(EDIT_KEY);

        const rowsAtSeq1 = await checker.operation.count({ where: { docId, seq: 1 } });
        expect(rowsAtSeq1, "rows held at seq 1 after the resend (0 means a hole)").toBeGreaterThan(0);
        const document = await checker.document.findUnique({ where: { id: docId } });
        expect(document?.latestSeq).toBe(1);

        const tick = (restarted.roomManager as unknown as { tick(id: string): Promise<void> }).tick.bind(
          restarted.roomManager,
        );
        await tick(docId);
        const gapWarnings = warnSpy.mock.calls.filter(([message]) => String(message).includes("still has a gap"));
        expect(gapWarnings, "catch-up gap warnings after the resend").toHaveLength(0);
        warnSpy.mockRestore();
        client2.close();
      } finally {
        await restarted?.close();
        await pendingOps.close();
        await checker.$disconnect();
      }
    },
    30_000,
  );
});
