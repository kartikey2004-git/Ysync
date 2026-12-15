import { createConfiguredServer } from "./bootstrap.js";
import { logger, errorMeta } from "./logger.js";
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
