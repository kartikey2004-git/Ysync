import { randomUUID } from "node:crypto";
import { opIdOf, opIdKeyOf, opIdToString, type Op } from "@ysync/crdt";
import type { PresenceEntry } from "./presence/PresenceStore.js";
import type { PresenceStore } from "./presence/PresenceStore.js";
import type { PubSubBus } from "./pubsub/PubSubBus.js";
import type { SeqAllocator } from "./seq/SeqAllocator.js";
import { InMemoryPendingOpStore, type PendingOpStore } from "./pending/PendingOpStore.js";
import type { LoadedDocument, PersistenceStore } from "./persistence/PersistenceStore.js";
import { Room } from "./room.js";
import type { WebSocket } from "ws";
import { logger, errorMeta, summarizeOpIds } from "./logger.js";

interface RoomEntry {
  room: Room;
  sweepTimer: ReturnType<typeof setInterval>;
  emptySince: number | null;
  snapshotInFlight: boolean;
  rebuildInFlight: boolean;
}

interface OpFanoutPayload {
  originId: string;
  seq: number;
  ops: Op[];
}

type PresenceFanoutPayload =
  | { originId: string; kind: "update"; entry: PresenceEntry }
  | { originId: string; kind: "leave"; replicaId: string };

export interface RoomManagerOptions {
  pubSubBus: PubSubBus;
  presenceStore: PresenceStore;
  seqAllocator: SeqAllocator;
  persistenceStore: PersistenceStore;
  presenceTtlMs?: number;
  sweepIntervalMs?: number;
  idleTimeoutMs?: number;
  snapshotOpThreshold?: number;
  pendingOps?: PendingOpStore;
}

function docChannel(docId: string): string {
  return `doc:${docId}`;
}

function presenceChannel(docId: string): string {
  return `presence:${docId}`;
}

export class RoomManager {
  private readonly rooms = new Map<string, RoomEntry>();
  private readonly processId = randomUUID();
  private readonly pubSubBus: PubSubBus;
  private readonly presenceStore: PresenceStore;
  private readonly seqAllocator: SeqAllocator;
  private readonly persistenceStore: PersistenceStore;
  private readonly presenceTtlMs: number;
  private readonly sweepIntervalMs: number;
  private readonly idleTimeoutMs: number;
  private readonly snapshotOpThreshold: number;
  private readonly pendingOps: PendingOpStore;

  constructor(options: RoomManagerOptions) {
    this.pubSubBus = options.pubSubBus;
    this.presenceStore = options.presenceStore;
    this.seqAllocator = options.seqAllocator;
    this.persistenceStore = options.persistenceStore;
    this.presenceTtlMs = options.presenceTtlMs ?? 30_000;
    this.sweepIntervalMs = options.sweepIntervalMs ?? 10_000;
    this.idleTimeoutMs = options.idleTimeoutMs ?? 5 * 60_000;
    this.snapshotOpThreshold = options.snapshotOpThreshold ?? 50;
    this.pendingOps = options.pendingOps ?? new InMemoryPendingOpStore();
  }

  async getOrCreateRoom(docId: string): Promise<Room> {
    const existing = this.rooms.get(docId);
    if (existing) {
      logger.debug("room reused", { docId, roomCount: this.rooms.size });
      return existing.room;
    }

    let snapshot, snapshotSeq, ops, latestSeq;
    try {
      ({ snapshot, snapshotSeq, ops, latestSeq } = await this.persistenceStore.load(docId));
    } catch (err) {
      logger.error("persistenceStore.load failed", { docId, error: errorMeta(err) });
      throw new Error(`failed to load document ${docId} from persistence`);
    }
    logger.debug("document loaded from persistence", {
      docId,
      opBatchCount: ops.length,
      snapshotSeq,
      latestSeq,
      hasSnapshot: snapshot.length > 0,
    });

    const room = Room.hydrate(docId, snapshot, snapshotSeq, ops, latestSeq);
    const entry: RoomEntry = {
      room,
      emptySince: null,
      snapshotInFlight: false,
      rebuildInFlight: false,
      sweepTimer: setInterval(() => {
        void this.tick(docId);
      }, this.sweepIntervalMs),
    };
    this.rooms.set(docId, entry);

    try {
      await this.pubSubBus.subscribe(docChannel(docId), (raw) => {
        void this.handleRemoteOp(docId, raw);
      });
      await this.pubSubBus.subscribe(presenceChannel(docId), (raw) => {
        void this.handleRemotePresence(docId, raw);
      });
    } catch (err) {
      logger.error("pubSubBus.subscribe failed", { docId, error: errorMeta(err) });
      clearInterval(entry.sweepTimer);
      this.rooms.delete(docId);
      throw new Error(`failed to subscribe to pub/sub channels for document ${docId}`);
    }

    logger.info("room created", { docId, roomCount: this.rooms.size, latestSeq });
    return room;
  }

  async join(
    docId: string,
    replicaId: string,
    socket: WebSocket,
    sinceSeq = 0,
  ): Promise<{ kind: "sync"; seq: number; ops: Op[] } | { kind: "snapshot"; seq: number; state: ReturnType<Room["snapshot"]> }> {
    logger.debug("roomManager join start", { docId, replicaId, sinceSeq });
    const room = await this.getOrCreateRoom(docId);
    const roomEntry = this.rooms.get(docId);
    if (roomEntry) await this.catchUpFromPersistence(docId, roomEntry);
    const previousSocket = room.join(replicaId, socket);
    if (previousSocket && previousSocket !== socket && previousSocket.readyState === previousSocket.OPEN) {
      logger.warn("closing previous socket for replicaId (replaced by a new connection)", { docId, replicaId });
      previousSocket.close(4000, "replaced by a newer connection for this replicaId");
    }
    logger.info("client added", { docId, replicaId, clientCount: room.replicaIds().length });
    const entry = this.rooms.get(docId);
    if (entry) entry.emptySince = null;

    const incremental = room.getOpsSince(sinceSeq);
    const result: { kind: "sync"; seq: number; ops: Op[] } | { kind: "snapshot"; seq: number; state: ReturnType<Room["snapshot"]> } =
      incremental !== null
        ? { kind: "sync", seq: room.currentSeq(), ops: incremental }
        : { kind: "snapshot", seq: room.currentSeq(), state: room.snapshot() };
    logger.debug("roomManager join done", { docId, replicaId, kind: result.kind, seq: result.seq });
    return result;
  }

  async leave(docId: string, replicaId: string, socket?: WebSocket): Promise<void> {
    const entry = this.rooms.get(docId);
    entry?.room.leave(replicaId, socket);
    logger.info("client removed", { docId, replicaId, clientCount: entry?.room.replicaIds().length ?? 0 });
    if (entry?.room.isEmpty()) {
      entry.emptySince = Date.now();
      logger.info("room emptied", { docId });
    }
    await this.removePresence(docId, replicaId);
  }

  async applyClientOp(docId: string, senderReplicaId: string, ops: Op[], requestedSeq?: number): Promise<void> {
    const room = await this.getOrCreateRoom(docId);
    const opIds = ops.map(opIdKeyOf);

    let seq: number;
    if (requestedSeq !== undefined) {
      const verdict = await this.checkResend(docId, requestedSeq, ops);
      if (verdict.kind === "conflict") {
        logger.warn("resend rejected: seq is held by a different op", {
          docId,
          replicaId: senderReplicaId,
          seq: requestedSeq,
          ...summarizeOpIds(opIds),
          holderOpIds: verdict.holderOpIds,
        });
        room.sendTo(senderReplicaId, {
          type: "error",
          code: "SEQ_CONFLICT",
          message: "that sequence number already holds a different edit, so this resend was rejected",
          seq: requestedSeq,
          opIds: ops.map(opIdOf),
        });
        return;
      }
      seq = requestedSeq;
    } else {
      try {
        seq = await this.seqAllocator.next(docId);
      } catch (err) {
        logger.error("seqAllocator.next failed", { docId, replicaId: senderReplicaId, error: errorMeta(err) });
        room.sendTo(senderReplicaId, {
          type: "error",
          code: "SEQ_ALLOC_FAILED",
          message: "could not allocate a sequence number for your edit — it was not applied, please retry",
        });
        return;
      }
    }

    if (seq > room.lastAppliedSeq() + 1) {
      const roomEntry = this.rooms.get(docId);
      if (roomEntry) await this.catchUpFromPersistence(docId, roomEntry);
    }
    const newlyApplied = room.applyOps(ops, seq);
    logger.debug("operation applied to room", { docId, replicaId: senderReplicaId, seq, newlyApplied, ...summarizeOpIds(opIds) });

    if (newlyApplied) {
      room.broadcast({ type: "broadcast-op", docId, seq, ops }, senderReplicaId);
      const fanoutPayload: OpFanoutPayload = { originId: this.processId, seq, ops };
      try {
        await this.pubSubBus.publish(docChannel(docId), JSON.stringify(fanoutPayload));
        logger.debug("operation published", { docId, channel: docChannel(docId), seq, ...summarizeOpIds(opIds) });
      } catch (err) {
        logger.error("pubSubBus.publish failed", { docId, replicaId: senderReplicaId, seq, error: errorMeta(err) });
      }
    }

    try {
      await this.persistenceStore.appendOps(docId, seq, ops);
      logger.info("operation persisted", { docId, replicaId: senderReplicaId, seq, ...summarizeOpIds(opIds) });
      if (requestedSeq !== undefined) await this.clearPendingRecord(docId, seq);
      room.sendTo(senderReplicaId, { type: "ack", docId, seq, opIds: ops.map(opIdOf) });
    } catch (err) {
      logger.error("failed to persist operation", {
        docId,
        replicaId: senderReplicaId,
        seq,
        ...summarizeOpIds(opIds),
        error: errorMeta(err),
      });
      await this.recordPendingRecord(docId, seq, ops);
      room.sendTo(senderReplicaId, {
        type: "error",
        code: "PERSIST_FAILED",
        message: "your edit was applied and shared, but could not be durably saved — it will be retried on reconnect",
        seq,
        opIds: ops.map(opIdOf),
      });
    }
  }

  private async checkResend(
    docId: string,
    seq: number,
    ops: Op[],
  ): Promise<{ kind: "ok" } | { kind: "conflict"; holderOpIds: string[] }> {
    const recorded = await this.pendingOps.get(docId, seq);
    const holders = recorded ? recorded.map(opIdToString) : await this.persistedOpKeysAt(docId, seq);
    if (holders.length === 0) return { kind: "ok" };
    const holderSet = new Set(holders);
    return ops.map(opIdKeyOf).every((key) => holderSet.has(key)) ? { kind: "ok" } : { kind: "conflict", holderOpIds: holders };
  }

  private async persistedOpKeysAt(docId: string, seq: number): Promise<string[]> {
    const batches = await this.persistenceStore.loadOpsRange(docId, seq, seq);
    return batches.flatMap((batch) => batch.ops.map(opIdKeyOf));
  }

  private async recordPendingRecord(docId: string, seq: number, ops: Op[]): Promise<void> {
    try {
      await this.pendingOps.record(docId, seq, ops.map(opIdOf));
    } catch (err) {
      logger.error("failed to record pending ops for seq", { docId, seq, error: errorMeta(err) });
    }
  }

  private async clearPendingRecord(docId: string, seq: number): Promise<void> {
    try {
      await this.pendingOps.clear(docId, seq);
    } catch (err) {
      logger.warn("failed to clear pending ops record", { docId, seq, error: errorMeta(err) });
    }
  }

  async updatePresence(docId: string, senderReplicaId: string, awareness: Omit<PresenceEntry, "replicaId">): Promise<void> {
    const room = await this.getOrCreateRoom(docId);
    const entry: PresenceEntry = { replicaId: senderReplicaId, ...awareness };

    try {
      await this.presenceStore.set(docId, entry, this.presenceTtlMs);
    } catch (err) {
      logger.error("presenceStore.set failed", { docId, replicaId: senderReplicaId, error: errorMeta(err) });
      return;
    }
    logger.debug("presence update", { docId, replicaId: senderReplicaId });

    room.broadcast({ type: "presence-update", docId, ...entry }, senderReplicaId);

    const payload: PresenceFanoutPayload = { originId: this.processId, kind: "update", entry };
    try {
      await this.pubSubBus.publish(presenceChannel(docId), JSON.stringify(payload));
    } catch (err) {
      logger.error("pubSubBus.publish (presence) failed", { docId, replicaId: senderReplicaId, error: errorMeta(err) });
    }
  }

  async removePresence(docId: string, replicaId: string): Promise<void> {
    try {
      await this.presenceStore.remove(docId, replicaId);
    } catch (err) {
      logger.error("presenceStore.remove failed", { docId, replicaId, error: errorMeta(err) });
    }

    this.rooms.get(docId)?.room.broadcast({ type: "presence-leave", docId, replicaId }, replicaId);

    const payload: PresenceFanoutPayload = { originId: this.processId, kind: "leave", replicaId };
    try {
      await this.pubSubBus.publish(presenceChannel(docId), JSON.stringify(payload));
    } catch (err) {
      logger.error("pubSubBus.publish (presence leave) failed", { docId, replicaId, error: errorMeta(err) });
    }
  }

  async listPresence(docId: string) {
    return this.presenceStore.list(docId);
  }

  async close(): Promise<void> {
    for (const entry of this.rooms.values()) {
      clearInterval(entry.sweepTimer);
    }
    this.rooms.clear();
  }

  private async handleRemoteOp(docId: string, raw: string): Promise<void> {
    try {
      const payload = JSON.parse(raw) as OpFanoutPayload;
      if (payload.originId === this.processId) return;

      const entry = this.rooms.get(docId);
      if (!entry) return;
      if (payload.seq > entry.room.lastAppliedSeq() + 1) {
        await this.catchUpFromPersistence(docId, entry);
      }
      if (!entry.room.applyOps(payload.ops, payload.seq)) return;
      entry.room.broadcast({ type: "broadcast-op", docId, seq: payload.seq, ops: payload.ops });
      logger.info("remote operation delivered", {
        docId,
        seq: payload.seq,
        ...summarizeOpIds(payload.ops.map(opIdKeyOf)),
        originId: payload.originId,
      });

      try {
        await this.persistenceStore.appendOps(docId, payload.seq, payload.ops);
      } catch (err) {
        logger.debug("redundant appendOps from fan-out failed (expected if already persisted by origin)", {
          docId,
          seq: payload.seq,
          error: errorMeta(err),
        });
      }
    } catch (err) {
      logger.error("handleRemoteOp failed", { docId, error: errorMeta(err) });
    }
  }

  private async handleRemotePresence(docId: string, raw: string): Promise<void> {
    try {
      const payload = JSON.parse(raw) as PresenceFanoutPayload;

      if (payload.originId === this.processId) return;

      const entry = this.rooms.get(docId);
      if (!entry) return;
      if (payload.kind === "update") {
        entry.room.broadcast({ type: "presence-update", docId, ...payload.entry });
      } else {
        entry.room.broadcast({ type: "presence-leave", docId, replicaId: payload.replicaId });
      }
    } catch (err) {
      logger.error("handleRemotePresence failed", { docId, error: errorMeta(err) });
    }
  }

  private async fillRange(docId: string, room: Room, fromSeq: number, toSeq: number): Promise<void> {
    if (fromSeq > toSeq) return;
    try {
      const batches = await this.persistenceStore.loadOpsRange(docId, fromSeq, toSeq);
      for (const batch of batches) room.applyOps(batch.ops, batch.seq);
      logger.info("gap filled from persistence", {
        docId,
        fromSeq,
        toSeq,
        batchCount: batches.length,
        lastAppliedSeq: room.lastAppliedSeq(),
      });
    } catch (err) {
      logger.error("failed to load op range for gap fill", { docId, fromSeq, toSeq, error: errorMeta(err) });
    }
  }

  private async catchUpFromPersistence(docId: string, entry: RoomEntry): Promise<void> {
    const { room } = entry;
    let latestSeq: number;
    try {
      latestSeq = await this.persistenceStore.loadLatestSeq(docId);
    } catch (err) {
      logger.error("failed to read latestSeq for catch-up", { docId, error: errorMeta(err) });
      return;
    }
    if (room.lastAppliedSeq() >= latestSeq) return;
    await this.fillRange(docId, room, room.lastAppliedSeq() + 1, latestSeq);
    if (room.lastAppliedSeq() >= latestSeq) return;

    let loaded;
    try {
      loaded = await this.persistenceStore.load(docId);
    } catch (err) {
      logger.error("failed to load document for gap check", { docId, error: errorMeta(err) });
      return;
    }
    if (loaded.snapshotSeq >= room.lastAppliedSeq() + 1) {
      await this.rebuildRoom(docId, entry, loaded);
      return;
    }
    logger.warn("room still has a gap after catch-up: persistence is missing ops below latestSeq", {
      docId,
      lastAppliedSeq: room.lastAppliedSeq(),
      latestSeq,
    });
  }

  private async rebuildRoom(docId: string, entry: RoomEntry, loaded: LoadedDocument): Promise<void> {
    if (entry.rebuildInFlight) return;
    entry.rebuildInFlight = true;
    try {
      const frontierBefore = entry.room.lastAppliedSeq();
      const rebuilt = Room.hydrate(docId, loaded.snapshot, loaded.snapshotSeq, loaded.ops, loaded.latestSeq);
      entry.room.adoptRebuilt(rebuilt);
      entry.room.broadcast({
        type: "snapshot",
        docId,
        seq: entry.room.currentSeq(),
        state: entry.room.snapshot(),
      });
      logger.warn("room rebuilt from snapshot after an unrecoverable gap", {
        docId,
        frontierBefore,
        snapshotSeq: loaded.snapshotSeq,
        frontierAfter: entry.room.lastAppliedSeq(),
      });
    } catch (err) {
      logger.error("room rebuild failed", { docId, error: errorMeta(err) });
    } finally {
      entry.rebuildInFlight = false;
    }
  }

  private async snapshotRoom(docId: string): Promise<void> {
    const entry = this.rooms.get(docId);
    if (!entry) return;
    if (entry.snapshotInFlight) return;
    entry.snapshotInFlight = true;
    try {
      const { room } = entry;

      const atSeq = room.currentSeq();
      if (room.lastAppliedSeq() < atSeq) {
        logger.warn("skipping snapshot: room has a gap below atSeq", { docId, lastAppliedSeq: room.lastAppliedSeq(), atSeq });
        return;
      }

      room.compactTombstones();
      const state = room.snapshot();
      await this.persistenceStore.writeSnapshot(docId, atSeq, state);
      room.advanceCoverageFloor(atSeq);
      logger.info("snapshot persisted", { docId, atSeq, nodeCount: state.length });
    } finally {
      entry.snapshotInFlight = false;
    }
  }

  private async tick(docId: string): Promise<void> {
    const entry = this.rooms.get(docId);
    if (!entry) return;

    try {
      const expired = await this.presenceStore.sweep(docId);
      for (const replicaId of expired) {
        entry.room.broadcast({ type: "presence-leave", docId, replicaId });
        const payload: PresenceFanoutPayload = { originId: this.processId, kind: "leave", replicaId };
        await this.pubSubBus.publish(presenceChannel(docId), JSON.stringify(payload));
      }

      await this.catchUpFromPersistence(docId, entry);

      if (entry.room.getOpsSinceSnapshot() >= this.snapshotOpThreshold) {
        await this.snapshotRoom(docId);
      }

      if (entry.room.isEmpty()) {
        entry.emptySince ??= Date.now();
        if (Date.now() - entry.emptySince >= this.idleTimeoutMs) {
          await this.pubSubBus.unsubscribe(docChannel(docId));
          await this.pubSubBus.unsubscribe(presenceChannel(docId));
          clearInterval(entry.sweepTimer);
          this.rooms.delete(docId);
          logger.info("room evicted (idle timeout)", { docId, roomCount: this.rooms.size });
        }
      } else {
        entry.emptySince = null;
      }
    } catch (err) {
      logger.error("tick failed", { docId, error: errorMeta(err) });
    }
  }
}
