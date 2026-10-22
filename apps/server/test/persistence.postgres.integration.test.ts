import { afterAll, describe, expect, test } from "vitest";
import type { Op } from "@ysync/crdt";
import { createPrismaClient } from "@ysync/database";
import { PrismaPersistenceStore } from "../src/persistence/PrismaPersistenceStore.js";

const DATABASE_URL = process.env.DATABASE_URL ?? "postgresql://postgres:postgres@localhost:5432/ysync";
const DOC_PREFIX = "ysync:test:";
const STRICT = process.env.RUN_INTEGRATION === "1";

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

const postgresAvailable = await isPostgresReachable(DATABASE_URL);
if (STRICT && !postgresAvailable) {
  throw new Error(
    `RUN_INTEGRATION=1 but Postgres is not reachable at DATABASE_URL=${DATABASE_URL}. ` +
      `Start the test services with "docker compose -f docker-compose.test.yml up -d" ` +
      `and apply migrations, or point DATABASE_URL at a running test database.`,
  );
}

async function deleteTestRows(url: string): Promise<void> {
  const prisma = createPrismaClient(url);
  try {
    const where = { docId: { startsWith: DOC_PREFIX } };
    await prisma.operation.deleteMany({ where });
    await prisma.snapshot.deleteMany({ where });
    await prisma.document.deleteMany({ where: { id: { startsWith: DOC_PREFIX } } });
  } finally {
    await prisma.$disconnect();
  }
}

function insertOp(
  counter: number,
  replicaId: string,
  value: string,
  originId: { counter: number; replicaId: string } | null = null,
): Op {
  return { type: "insert", id: { counter, replicaId }, originId, value };
}

afterAll(async () => {
  if (!postgresAvailable) return;
  await deleteTestRows(DATABASE_URL);
});

describe.skipIf(!postgresAvailable)("PrismaPersistenceStore (requires a live Postgres at DATABASE_URL)", () => {
  test("appendOps then load() round-trips through real Postgres", async () => {
    const store = new PrismaPersistenceStore(DATABASE_URL);
    const docId = `${DOC_PREFIX}doc-${Date.now()}-a`;
    const opA = insertOp(1, "alice", "h");
    const opB = insertOp(2, "alice", "i", { counter: 1, replicaId: "alice" });

    await store.appendOps(docId, 1, [opA, opB]);
    const loaded = await store.load(docId);

    expect(loaded.ops).toEqual([{ seq: 1, ops: [opA, opB] }]);
    expect(loaded.latestSeq).toBe(1);
    expect(loaded.snapshot).toEqual([]);

    await store.close();
  });

  test("appendOps is idempotent for a repeated opId (unique constraint + skipDuplicates)", async () => {
    const store = new PrismaPersistenceStore(DATABASE_URL);
    const docId = `${DOC_PREFIX}doc-${Date.now()}-b`;
    const op = insertOp(1, "alice", "h");

    await store.appendOps(docId, 1, [op]);
    await store.appendOps(docId, 1, [op]);

    const loaded = await store.load(docId);
    expect(loaded.ops).toEqual([{ seq: 1, ops: [op] }]);

    await store.close();
  });

  test("writeSnapshot compacts prior ops in real Postgres", async () => {
    const store = new PrismaPersistenceStore(DATABASE_URL);
    const docId = `${DOC_PREFIX}doc-${Date.now()}-c`;
    const opA = insertOp(1, "alice", "h");
    await store.appendOps(docId, 1, [opA]);

    const snapshotState = [{ id: { counter: 1, replicaId: "alice" }, originId: null, value: "h", tombstone: false }];
    await store.writeSnapshot(docId, 1, snapshotState);

    const opB = insertOp(2, "alice", "i", { counter: 1, replicaId: "alice" });
    await store.appendOps(docId, 2, [opB]);

    const loaded = await store.load(docId);
    expect(loaded.snapshotSeq).toBe(1);
    expect(loaded.snapshot).toEqual(snapshotState);
    expect(loaded.ops).toEqual([{ seq: 2, ops: [opB] }]);

    await store.close();
  });

  test("appendOps then load() round-trips a format op through real Postgres", async () => {
    const store = new PrismaPersistenceStore(DATABASE_URL);
    const docId = `${DOC_PREFIX}doc-${Date.now()}-e`;
    const opA = insertOp(1, "alice", "h");
    const formatOp: Op = {
      type: "format",
      id: { counter: 2, replicaId: "alice" },
      targetId: { counter: 1, replicaId: "alice" },
      mark: "bold",
      value: true,
    };

    await store.appendOps(docId, 1, [opA, formatOp]);
    const loaded = await store.load(docId);

    expect(loaded.ops).toEqual([{ seq: 1, ops: [opA, formatOp] }]);

    await store.close();
  });

  test("document.latestSeq never regresses even if a lower-seq appendOps commits after a higher one", async () => {
    const store = new PrismaPersistenceStore(DATABASE_URL);
    const docId = `${DOC_PREFIX}doc-${Date.now()}-d`;

    await store.appendOps(docId, 5, [insertOp(5, "alice", "e")]);
    await store.appendOps(docId, 3, [insertOp(3, "alice", "c")]);

    const loaded = await store.load(docId);
    expect(loaded.latestSeq).toBe(5);

    await store.close();
  });
});
