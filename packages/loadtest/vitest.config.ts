import { defineConfig } from "vitest/config";
import { resolve } from "node:path";

export default defineConfig({
  resolve: {
    alias: {
      "@busflow/inventory": resolve(__dirname, "../inventory/src/index.ts"),
      "@busflow/state-machine": resolve(__dirname, "../state-machine/src/index.ts"),
    },
  },
  test: { include: ["test/**/*.test.ts"], fileParallelism: false, testTimeout: 30_000, hookTimeout: 30_000 },
});
