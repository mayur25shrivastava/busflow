import { defineConfig, devices } from "@playwright/test";

/**
 * End-to-end tests drive a REAL stack: the API (with its worker runtime in-process), MongoDB (replica set), Redis and the
 * Vite dev server in front, exactly as a developer runs it. Needs MongoDB and Redis running locally (see the README).
 * Each run uses a fresh database name and Redis db 5, so it never touches development data.
 */
const API_PORT = 4100;
const WEB_PORT = 5174;
const run = Date.now();
export const E2E = {
  api: `http://127.0.0.1:${API_PORT}/api/v1`,
  adminEmail: "admin@e2e.busflow.dev",
  adminPassword: "e2e-admin-password",
  dbName: `busflow_e2e_${run}`,
};

const apiEnv = {
  NODE_ENV: "development",
  PORT: String(API_PORT),
  LOG_LEVEL: "warn",
  MONGO_URL: process.env.E2E_MONGO_URL ?? `mongodb://127.0.0.1:27017/${E2E.dbName}?replicaSet=rs0`,
  REDIS_URL: process.env.E2E_REDIS_URL ?? "redis://127.0.0.1:6379/5",
  JWT_ACCESS_SECRET: "e2e-access-secret-0123456789abcdef0123",
  WEBHOOK_SECRET: "e2e-webhook-secret-0123456789",
  ADMIN_EMAIL: E2E.adminEmail,
  ADMIN_PASSWORD: E2E.adminPassword,
  BCRYPT_ROUNDS: "4",
  RATE_LIMIT_ENABLED: "false",
  WORKERS_IN_API: "true",
  OUTBOX_POLL_MS: "100",
  SWEEP_INTERVAL_SECONDS: "5",
  OFFER_TTL_SECONDS: "60",
};

export default defineConfig({
  testDir: "./e2e",
  timeout: 60_000,
  expect: { timeout: 10_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [["list"]],
  globalTeardown: "./e2e/teardown.ts",
  use: { baseURL: `http://127.0.0.1:${WEB_PORT}`, trace: "retain-on-failure", screenshot: "only-on-failure" },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: [
    {
      command: "pnpm --filter @busflow/api exec tsx src/server.ts",
      cwd: "../..",
      url: `http://127.0.0.1:${API_PORT}/health`,
      env: { ...process.env, ...apiEnv } as Record<string, string>,
      reuseExistingServer: false,
      timeout: 60_000,
    },
    {
      command: `pnpm --filter @busflow/web exec vite --port ${WEB_PORT} --strictPort`,
      cwd: "../..",
      url: `http://127.0.0.1:${WEB_PORT}`,
      env: { ...process.env, VITE_API_PROXY: `http://127.0.0.1:${API_PORT}` } as Record<string, string>,
      reuseExistingServer: false,
      timeout: 60_000,
    },
  ],
});
