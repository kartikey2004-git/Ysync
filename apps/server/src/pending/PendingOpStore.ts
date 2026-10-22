import type { OpId } from "@ysync/crdt";

export interface PendingOpStore {
  record(docId: string, seq: number, opIds: OpId[]): Promise<void>;
  get(docId: string, seq: number): Promise<OpId[] | null>;
  clear(docId: string, seq: number): Promise<void>;
  close(): Promise<void>;
}

export class InMemoryPendingOpStore implements PendingOpStore {
  private readonly records = new Map<string, OpId[]>();

  async record(docId: string, seq: number, opIds: OpId[]): Promise<void> {
    this.records.set(`${docId}#${seq}`, opIds);
  }

  async get(docId: string, seq: number): Promise<OpId[] | null> {
    return this.records.get(`${docId}#${seq}`) ?? null;
  }

  async clear(docId: string, seq: number): Promise<void> {
    this.records.delete(`${docId}#${seq}`);
  }

  async close(): Promise<void> {
    this.records.clear();
  }
}
