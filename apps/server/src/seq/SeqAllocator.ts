export interface SeqAllocator {
  next(docId: string): Promise<number>;
  current(docId: string): Promise<number>;
  close(): Promise<void>;
}
