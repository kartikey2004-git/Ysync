import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";


const db = vi.hoisted(() => ({
  addToOutbox: vi.fn<(record: unknown) => Promise<void>>(async () => undefined),
  removeFromOutbox: vi.fn<(docId: string, opId: string) => Promise<void>>(async () => undefined),
  listOutbox: vi.fn(async () => []),
  getOrCreateReplica: vi.fn(async () => ({ docId: "doc-1", replicaId: "alice", name: "Alice", color: "#111111" })),
  loadDocumentRecord: vi.fn(async () => null),
  saveDocumentRecord: vi.fn(async () => {}),
}));

vi.mock("./db", () => db);

import { DocumentClient } from "./documentClient";

type Listener = (event: { data?: string }) => void;

class FakeWebSocket {
  static OPEN = 1;
  static instances: FakeWebSocket[] = [];
  readyState = 0;
  readonly sent: string[] = [];
  private readonly listeners = new Map<string, Listener[]>();

  constructor(readonly url: string) {
    FakeWebSocket.instances.push(this);
  }

  addEventListener(type: string, listener: Listener): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = 3;
  }

  open(): void {
    this.readyState = FakeWebSocket.OPEN;
    this.emit("open", {});
  }

  receive(message: unknown): void {
    this.emit("message", { data: JSON.stringify(message) });
  }

  sentMessages(): Array<{ type: string; seq?: number; ops?: Array<{ id: { counter: number; replicaId: string } }> }> {
    return this.sent.map((raw) => JSON.parse(raw));
  }

  private emit(type: string, event: { data?: string }): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}

async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

async function connectedClient(): Promise<{ client: DocumentClient; ws: FakeWebSocket }> {
  const client = new DocumentClient("doc-1", "ws://test");
  await settle();
  const ws = FakeWebSocket.instances[0]!;
  ws.open();
  ws.receive({ type: "snapshot", docId: "doc-1", seq: 0, state: [] });
  return { client, ws };
}

function typeOneLetter(client: DocumentClient, ws: FakeWebSocket) {
  client.applyLocalEdits([{ kind: "insert", index: 0, value: "a" }]);
  const sent = ws.sentMessages().filter((message) => message.type === "op");
  const op = sent[sent.length - 1]!.ops![0]!;
  return { op, opKey: `${op.id.counter}@${op.id.replicaId}` };
}

function persistFailed(ws: FakeWebSocket, seq: number, op: { id: { counter: number; replicaId: string } }): void {
  ws.receive({ type: "error", code: "PERSIST_FAILED", message: "could not save", seq, opIds: [op.id] });
}

beforeEach(() => {
  FakeWebSocket.instances = [];
  vi.stubGlobal("WebSocket", FakeWebSocket);
  vi.useFakeTimers();
  db.addToOutbox.mockClear();
  db.removeFromOutbox.mockClear();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("client persist-failure retry", () => {
  test("a PERSIST_FAILED keeps the op in the outbox, tagged with the seq, and the resend carries the same seq and opId", async () => {
    const { client, ws } = await connectedClient();
    const { op, opKey } = typeOneLetter(client, ws);

    persistFailed(ws, 1, op);

    const saved = db.addToOutbox.mock.calls.at(-1)![0] as { opId: string; seq?: number };
    expect(saved).toMatchObject({ opId: opKey, seq: 1 });

    vi.advanceTimersByTime(1000);
    const resend = ws.sentMessages().filter((message) => message.type === "op").at(-1)!;
    expect(resend.seq).toBe(1);
    expect(resend.ops![0]!.id).toEqual(op.id);
  });

  test("retries stop after 5 sends in total, and an error is shown", async () => {
    const { client, ws } = await connectedClient();
    const { op } = typeOneLetter(client, ws);

    persistFailed(ws, 1, op);
    for (const delay of [1_000, 2_000, 4_000, 8_000]) {
      vi.advanceTimersByTime(delay);
      persistFailed(ws, 1, op);
    }
    vi.advanceTimersByTime(120_000);

    const resends = ws.sentMessages().filter((message) => message.type === "op" && message.seq === 1);
    expect(resends).toHaveLength(4);
    expect(client.getSnapshot().lastError).toContain("after 5 attempts");
  });

  test("an ack removes the op from the outbox and ends its retries", async () => {
    const { client, ws } = await connectedClient();
    const { op, opKey } = typeOneLetter(client, ws);
    persistFailed(ws, 1, op);

    ws.receive({ type: "ack", docId: "doc-1", seq: 1, opIds: [op.id] });
    await settle();

    expect(db.removeFromOutbox).toHaveBeenCalledWith("doc-1", opKey);
    const opsBefore = ws.sentMessages().filter((message) => message.type === "op").length;
    vi.advanceTimersByTime(120_000);
    expect(ws.sentMessages().filter((message) => message.type === "op")).toHaveLength(opsBefore);
  });
});
