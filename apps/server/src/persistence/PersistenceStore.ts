import type { Op, RgaSnapshotNode } from "@ysync/crdt";

export interface OpBatch {
  seq: number;
  ops: Op[];
}

export interface LoadedDocument {
  snapshot: RgaSnapshotNode[];
  snapshotSeq: number;
  ops: OpBatch[];
  latestSeq: number;
}
export interface PersistenceStore {
  load(docId: string): Promise<LoadedDocument>;
  appendOps(docId: string, seq: number, ops: Op[]): Promise<void>;
  writeSnapshot(
    docId: string,
    atSeq: number,
    state: RgaSnapshotNode[],
  ): Promise<void>;
  close(): Promise<void>;
}
