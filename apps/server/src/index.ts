import { createServer } from "./server.js";
import { RedisPubSubBus } from "./pubsub/RedisPubSubBus.js";
import { RedisPresenceStore } from "./presence/RedisPresenceStore.js";
import { RedisSeqAllocator } from "./seq/RedisSeqAllocator.js";
import { PrismaPersistenceStore } from "./persistence/PrismaPersistenceStore.js";
import { RedisPendingOpStore } from "./pending/RedisPendingOpStore.js";
import { logger, errorMeta } from "./logger.js";
import { resolveRequiredUrl } from "./config.js";

process.on("unhandledRejection", (reason) => {
  logger.error("unhandled promise rejection", { error: errorMeta(reason) });
});
process.on("uncaughtException", (err) => {
  logger.error("uncaught exception", { error: errorMeta(err) });
});

const port = Number(process.env.PORT ?? 8080);
const redisUrl = resolveRequiredUrl("REDIS_URL", process.env.REDIS_URL, "redis://localhost:6379");
const databaseUrl = resolveRequiredUrl(
  "DATABASE_URL",
  process.env.DATABASE_URL,
  "postgresql://postgres:postgres@localhost:5432/ysync",
);

const allowedOrigins = process.env.ALLOWED_ORIGINS?.split(",")
  .map((origin) => origin.trim())
  .filter((origin) => origin.length > 0);
if (!allowedOrigins || allowedOrigins.length === 0) {
  logger.warn("ALLOWED_ORIGINS not set — WS origin checking is disabled, any origin can connect");
}

logger.info("ysync server bootstrap starting", {
  port,
  usingRedisUrlFromEnv: Boolean(process.env.REDIS_URL),
  usingDatabaseUrlFromEnv: Boolean(process.env.DATABASE_URL),
  allowedOrigins: allowedOrigins ?? "disabled",
});

const { httpServer } = createServer({
  pubSubBus: new RedisPubSubBus(redisUrl),
  presenceStore: new RedisPresenceStore(redisUrl),
  seqAllocator: new RedisSeqAllocator(redisUrl),
  persistenceStore: new PrismaPersistenceStore(databaseUrl),
  pendingOps: new RedisPendingOpStore(redisUrl),
  allowedOrigins,
});

httpServer.listen(port, () => {
  logger.info("ysync server listening", { port });
});
