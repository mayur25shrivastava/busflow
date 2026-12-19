import { createLogger } from "@busflow/observability";
import { loadConfig } from "./config";
import { connectMongo, disconnectMongo } from "./db/connect";
import { createRedis } from "./db/redis";
import { createGateway } from "./modules/payments/factory";
import { buildServices } from "./services";
import { startWorkerRuntime } from "./worker/runtime";

/** Standalone worker process: queue consumer + outbox relay + maintenance. Run any number of them. */
async function main(): Promise<void> {
  const config = loadConfig();
  const log = createLogger({ service: "busflow-worker", level: config.LOG_LEVEL });
  await connectMongo(config.MONGO_URL);
  const redis = createRedis(config.REDIS_URL, log);
  const services = buildServices({ config, log, redis, gateway: createGateway(config) });
  const runtime = startWorkerRuntime({ config, log, services });
  log.info({ concurrency: config.WORKER_CONCURRENCY }, "worker started");

  let stopping = false;
  const shutdown = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    log.info({ signal }, "worker shutting down");
    await runtime.stop(15_000);
    await Promise.allSettled([redis.quit(), disconnectMongo()]);
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((err) => {
  console.error("worker failed to start:", err);
  process.exit(1);
});
