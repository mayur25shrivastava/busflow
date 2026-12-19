import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

// In development the browser talks to Vite, which forwards /api to the API process (no CORS needed,
// and the SSE stream goes through the same origin). In production put both behind one reverse proxy.
const API = process.env.VITE_API_PROXY ?? "http://localhost:4000";

export default defineConfig({
  plugins: [react()],
  server: { port: 5173, proxy: { "/api": { target: API, changeOrigin: false } } },
  preview: { port: 5173, proxy: { "/api": { target: API, changeOrigin: false } } },
  test: { environment: "node", include: ["src/**/*.test.ts"] },
});
