import { defineConfig } from "vitest/config";
import { resolve } from "node:path";

export default defineConfig({
  resolve: {
    alias: {
      "@busflow/shared": resolve(__dirname, "../../packages/shared/src/index.ts"),
      "@busflow/observability": resolve(__dirname, "../../packages/observability/src/index.ts"),
      "@busflow/inventory": resolve(__dirname, "../../packages/inventory/src/index.ts"),
      "@busflow/queue": resolve(__dirname, "../../packages/queue/src/index.ts"),
      "@busflow/state-machine": resolve(__dirname, "../../packages/state-machine/src/index.ts"),
    },
  },
  test: {
    include: ["test/**/*.test.ts"],
    // Integration tests share one MongoDB/Redis; each file uses its own database name,
    // but running files serially keeps the load predictable on small CI runners.
    fileParallelism: false,
    testTimeout: 20_000,
    hookTimeout: 30_000,
  },
});
