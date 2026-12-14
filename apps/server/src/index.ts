import { createConfiguredServer } from "./bootstrap.js";
import { logger, errorMeta } from "./logger.js";

// this is a last-resort safety net, not the primary fix — server.ts already catches every rejection from normal operation. This just stops an unknown bug from taking down the whole instance (Node 15+ kills the process on an unhandled rejection by default)
process.on("unhandledRejection", (reason) => {
  logger.error("unhandled promise rejection", { error: errorMeta(reason) });
});
process.on("uncaughtException", (err) => {
  logger.error("uncaught exception", { error: errorMeta(err) });
});

const port = Number(process.env.PORT ?? 8080);
const { httpServer } = createConfiguredServer();

httpServer.listen(port, () => {
  logger.info("ysync server listening", { port });
});
