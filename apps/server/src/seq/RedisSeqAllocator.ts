import { Redis } from "ioredis";
import type { SeqAllocator } from "./SeqAllocator.js";
import { logger, errorMeta } from "../logger.js";

export class RedisSeqAllocator implements SeqAllocator {
  private readonly redis: Redis;
  private readonly seqKey: (docId: string) => string;

  constructor(redisUrl: string, keyPrefix = "") {
    this.redis = new Redis(redisUrl);
    this.seqKey = (docId) => `${keyPrefix}doc:${docId}:seq`;
    this.redis.on("connect", () => logger.info("Redis seq allocator connected"));
    this.redis.on("reconnecting", () => logger.warn("Redis seq allocator reconnecting"));
    this.redis.on("end", () => logger.warn("Redis seq allocator connection ended"));
    this.redis.on("error", (err) => logger.error("Redis seq allocator connection error", { error: errorMeta(err) }));
  }

  async next(docId: string): Promise<number> {
    return this.redis.incr(this.seqKey(docId));
  }

  async current(docId: string): Promise<number> {
    const value = await this.redis.get(this.seqKey(docId));
    return value ? Number(value) : 0;
  }

  async close(): Promise<void> {
    await this.redis.quit();
  }
}
