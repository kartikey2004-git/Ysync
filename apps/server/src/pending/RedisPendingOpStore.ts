import { Redis } from "ioredis";
import type { OpId } from "@ysync/crdt";
import type { PendingOpStore } from "./PendingOpStore.js";

export class RedisPendingOpStore implements PendingOpStore {
  private readonly redis: Redis;
  private readonly key: (docId: string) => string;

  constructor(redisUrl: string, keyPrefix = "") {
    this.redis = new Redis(redisUrl);
    this.key = (docId) => `${keyPrefix}doc:${docId}:pending`;
  }

  async record(docId: string, seq: number, opIds: OpId[]): Promise<void> {
    await this.redis.hset(this.key(docId), String(seq), JSON.stringify(opIds));
  }

  async get(docId: string, seq: number): Promise<OpId[] | null> {
    const raw = await this.redis.hget(this.key(docId), String(seq));
    return raw === null ? null : (JSON.parse(raw) as OpId[]);
  }

  async clear(docId: string, seq: number): Promise<void> {
    await this.redis.hdel(this.key(docId), String(seq));
  }

  async close(): Promise<void> {
    await this.redis.quit();
  }
}
