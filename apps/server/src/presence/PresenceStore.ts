export interface PresenceEntry {
  replicaId: string;
  cursor?: number | null;
  selection?: { anchor: number; head: number } | null;
  name?: string;
  color?: string;
}


export interface PresenceStore {
  set(docId: string, entry: PresenceEntry, ttlMs: number): Promise<void>;
  remove(docId: string, replicaId: string): Promise<void>;
  list(docId: string): Promise<PresenceEntry[]>;
  sweep(docId: string): Promise<string[]>;
  close(): Promise<void>;
}
