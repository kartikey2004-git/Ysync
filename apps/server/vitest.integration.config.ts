import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: [
      "test/persistence.postgres.integration.test.ts",
      "test/redisPubSubBus.integration.test.ts",
      "test/snapshotDataLoss.integration.test.ts",
      "test/snapshotRebuildAfterGap.integration.test.ts",
      "test/persistFailureRetry.integration.test.ts",
    ],
    env: { RUN_INTEGRATION: "1" },
    fileParallelism: false,
    testTimeout: 10000,
  },
});
