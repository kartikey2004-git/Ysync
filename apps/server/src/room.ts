import { Rga, type RgaSnapshotNode, type Op } from "@ysync/crdt";
import type { ServerMessage } from "@ysync/protocol";
import type { OpBatch } from "./persistence/PersistenceStore.js";
import type { WebSocket } from "ws";

export class Room {
  readonly docId: string;
  private rga: Rga;
  private readonly sockets = new Map<string, WebSocket>();
  private seq = 0;
  private opsSinceSnapshot = 0;
  private opLog: OpBatch[] = [];
  private coverageFloor = 0;
  private lastApplied = 0;
  private readonly appliedAhead = new Set<number>();

  constructor(docId: string, initialRga?: Rga) {
    this.docId = docId;
    this.rga = initialRga ?? new Rga(`server:${docId}`);
  }

  static hydrate(docId: string, snapshot: RgaSnapshotNode[], snapshotSeq: number, trailingOpBatches: OpBatch[], latestSeq: number): Room {
    const rga = snapshot.length > 0 ? Rga.fromSnapshot(snapshot, `server:${docId}`) : new Rga(`server:${docId}`);
    const room = new Room(docId, rga);
    const flatOps = trailingOpBatches.flatMap((batch) => batch.ops);
    rga.applyAll(flatOps);
    room.seq = latestSeq;
    room.opsSinceSnapshot = flatOps.length;
    room.opLog = trailingOpBatches.slice();
    room.coverageFloor = snapshotSeq;
    room.lastApplied = snapshotSeq;
    for (const batch of trailingOpBatches) room.markApplied(batch.seq);
    return room;
  }

  getOpsSince(sinceSeq: number): Op[] | null {
    if (sinceSeq >= this.seq) return [];
    if (sinceSeq < this.coverageFloor) return null;
    const ops: Op[] = [];
    for (const batch of this.opLog) {
      if (batch.seq > sinceSeq) ops.push(...batch.ops);
    }
    return ops;
  }

  join(replicaId: string, socket: WebSocket): WebSocket | null {
    const previous = this.sockets.get(replicaId) ?? null;
    this.sockets.set(replicaId, socket);
    return previous;
  }

  leave(replicaId: string, socket?: WebSocket): void {
    if (socket && this.sockets.get(replicaId) !== socket) return;
    this.sockets.delete(replicaId);
  }

  hasSocket(replicaId: string): boolean {
    return this.sockets.has(replicaId);
  }

  isEmpty(): boolean {
    return this.sockets.size === 0;
  }

  replicaIds(): string[] {
    return [...this.sockets.keys()];
  }

  currentSeq(): number {
    return this.seq;
  }

  snapshot(): RgaSnapshotNode[] {
    return this.rga.toSnapshot();
  }

  applyOps(ops: Op[], seq: number): boolean {
    if (this.isApplied(seq)) return false;
    this.rga.applyAll(ops);
    this.seq = Math.max(this.seq, seq);
    this.opsSinceSnapshot += ops.length;
    this.opLog.push({ seq, ops });
    this.markApplied(seq);
    return true;
  }

  adoptRebuilt(rebuilt: Room): void {
    const pending = this.opLog.filter((batch) => batch.seq > rebuilt.lastApplied).sort((x, y) => x.seq - y.seq);
    this.rga = rebuilt.rga;
    this.seq = Math.max(this.seq, rebuilt.seq);
    this.opsSinceSnapshot = rebuilt.opsSinceSnapshot;
    this.opLog = rebuilt.opLog;
    this.coverageFloor = rebuilt.coverageFloor;
    this.lastApplied = rebuilt.lastApplied;
    this.appliedAhead.clear();
    for (const seq of rebuilt.appliedAhead) this.appliedAhead.add(seq);
    for (const batch of pending) this.applyOps(batch.ops, batch.seq);
  }

  lastAppliedSeq(): number {
    return this.lastApplied;
  }

  isApplied(seq: number): boolean {
    return seq <= this.lastApplied || this.appliedAhead.has(seq);
  }

  private markApplied(seq: number): void {
    if (seq <= this.lastApplied) return;
    this.appliedAhead.add(seq);
    while (this.appliedAhead.has(this.lastApplied + 1)) {
      this.lastApplied += 1;
      this.appliedAhead.delete(this.lastApplied);
    }
  }

  getOpsSinceSnapshot(): number {
    return this.opsSinceSnapshot;
  }

  advanceCoverageFloor(atSeq: number): void {
    this.coverageFloor = atSeq;
    this.opLog = this.opLog.filter((batch) => batch.seq > atSeq);
    this.opsSinceSnapshot = 0;
  }

  compactTombstones(): void {
    this.rga.compactTombstones();
  }

  sendTo(replicaId: string, message: ServerMessage): void {
    const socket = this.sockets.get(replicaId);
    if (!socket || socket.readyState !== socket.OPEN) return;
    socket.send(JSON.stringify(message));
  }

  broadcast(message: ServerMessage, exceptReplicaId?: string): void {
    const payload = JSON.stringify(message);
    for (const [replicaId, socket] of this.sockets) {
      if (replicaId === exceptReplicaId) continue;
      if (socket.readyState !== socket.OPEN) continue;
      socket.send(payload);
    }
  }
}
