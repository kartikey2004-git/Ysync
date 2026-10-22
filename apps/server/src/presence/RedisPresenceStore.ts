import { Redis } from "ioredis";
import type { PresenceEntry, PresenceStore } from "./PresenceStore.js";
import { logger, errorMeta } from "../logger.js";

export class RedisPresenceStore implements PresenceStore {
  private readonly redis: Redis;
  private readonly dataKey: (docId: string) => string;
  private readonly heartbeatKey: (docId: string) => string;

  constructor(redisUrl: string, keyPrefix = "") {
    this.redis = new Redis(redisUrl);
    this.dataKey = (docId) => `${keyPrefix}presence:${docId}:data`;
    this.heartbeatKey = (docId) => `${keyPrefix}presence:${docId}:heartbeat`;
    this.redis.on("connect", () => logger.info("Redis presence store connected"));
    this.redis.on("reconnecting", () => logger.warn("Redis presence store reconnecting"));
    this.redis.on("end", () => logger.warn("Redis presence store connection ended"));
    this.redis.on("error", (err) => logger.error("Redis presence store connection error", { error: errorMeta(err) }));
  }

  async set(docId: string, entry: PresenceEntry, ttlMs: number): Promise<void> {
    await this.redis
      .multi()
      .hset(this.dataKey(docId), entry.replicaId, JSON.stringify(entry))
      .zadd(this.heartbeatKey(docId), Date.now() + ttlMs, entry.replicaId)
      .exec();
  }

  async remove(docId: string, replicaId: string): Promise<void> {
    await this.redis.multi().hdel(this.dataKey(docId), replicaId).zrem(this.heartbeatKey(docId), replicaId).exec();
  }

  async list(docId: string): Promise<PresenceEntry[]> {
    const liveReplicaIds = await this.redis.zrangebyscore(this.heartbeatKey(docId), Date.now(), "+inf");
    if (liveReplicaIds.length === 0) return [];
    const raw = await this.redis.hmget(this.dataKey(docId), ...liveReplicaIds);
    return raw.filter((value): value is string => value !== null).map((value) => JSON.parse(value) as PresenceEntry);
  }

  async sweep(docId: string): Promise<string[]> {
    const expired = await this.redis.zrangebyscore(this.heartbeatKey(docId), "-inf", Date.now());
    if (expired.length === 0) return [];
    await this.redis.multi().zrem(this.heartbeatKey(docId), ...expired).hdel(this.dataKey(docId), ...expired).exec();
    return expired;
  }

  async close(): Promise<void> {
    await this.redis.quit();
  }
}
