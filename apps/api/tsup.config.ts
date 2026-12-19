import { defineConfig } from "tsup";

// Workspace packages are source-only (main points at src/*.ts), so bundle them into the output.
// Third-party dependencies stay external and are installed in the Docker image.
export default defineConfig({
  entry: ["src/server.ts", "src/worker.ts", "src/scripts/seed-demo.ts"],
  format: ["cjs"],
  target: "node20",
  outDir: "dist",
  clean: true,
  sourcemap: true,
  noExternal: [/^@busflow\//],
});
