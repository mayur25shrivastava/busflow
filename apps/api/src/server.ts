import { createLogger } from "@busflow/observability";
import { createApp } from "./app";
import { ensureBootstrapAdmin } from "./bootstrap";
import { loadConfig } from "./config";
import { connectMongo, disconnectMongo } from "./db/connect";
import { createRedis } from "./db/redis";
import { createGateway } from "./modules/payments/factory";
import { startWorkerRuntime } from "./worker/runtime";
import mongoose from "mongoose";

async function main() {
  const config = loadConfig();
  const log = createLogger({ service: "api", level: config.LOG_LEVEL });

  await connectMongo(config.MONGO_URL);
  // Confirming a booking is a multi-document transaction, which MongoDB only supports on a replica
  // set. Fail at boot with a clear message instead of on the first payment.
  const hello = await mongoose.connection.db!.admin().command({ hello: 1 });
  if (!hello.setName) {
    throw new Error("MongoDB must run as a replica set (transactions are required to confirm bookings). See docker-compose.yml.");
  }
  const redis = createRedis(config.REDIS_URL, log);
  // Redis is not required to boot (readiness reports it); connect in the background.
  redis.connect().catch((err: Error) => log.warn({ err: err.message }, "initial redis connect failed; retrying"));

  const { app, auth, trips, services, hub } = createApp({ config, log, redis, gateway: createGateway(config) });
  await ensureBootstrapAdmin(config, auth, log);
  const recovered = await trips.recoverDraftTrips();
  if (recovered > 0) log.warn({ recovered }, "recovered draft trips on startup");

  // Background work (hold expiry, outbox relay, waitlist, notifications, sweeps) runs in worker processes
  // (`pnpm --filter @busflow/api worker`). For single-process local dev, WORKERS_IN_API=true runs the same
  // runtime inside this process.
  const runtime = config.WORKERS_IN_API ? startWorkerRuntime({ config, log, services }) : undefined;

  const server = app.listen(config.PORT, () => log.info({ port: config.PORT, env: config.NODE_ENV }, "api listening"));

  // Graceful shutdown: stop accepting new connections, let in-flight requests finish, then
  // close the databases. A hard timeout guarantees we never hang past the orchestrator's grace period.
  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info({ signal }, "shutting down");
    const force = setTimeout(() => {
      log.error("graceful shutdown timed out; forcing exit");
      process.exit(1);
    }, 10_000);
    force.unref();
    void hub.close(); // open SSE streams would otherwise keep server.close() waiting
    server.close(async () => {
      try {
        await runtime?.stop(8_000).catch(() => undefined);
        await Promise.allSettled([disconnectMongo(), redis.quit()]);
      } finally {
        log.info("shutdown complete");
        process.exit(0);
      }
    });
    // Idle keep-alive connections would otherwise hold server.close() open.
    server.closeIdleConnections();
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("unhandledRejection", (reason) => {
    log.fatal({ err: reason }, "unhandled promise rejection");
    process.exit(1);
  });
}

main().catch((err) => {
  // Logger may not exist yet (config error), so write to stderr directly.
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
