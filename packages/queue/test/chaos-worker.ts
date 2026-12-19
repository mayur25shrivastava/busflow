/**
 * Child process used by the chaos test: a worker that gets killed with SIGKILL at random moments.
 * Each job records its id in the Redis SET "done:<queue>" (idempotent) after a short simulated task.
 */
import { Redis } from "ioredis";
import { Queue, Worker } from "../src";

const [queueName, url] = [process.env.QUEUE!, process.env.REDIS_URL!];
const redis = new Redis(url);
const queue = new Queue(redis, queueName);
const worker = new Worker(
  queue,
  async (job) => {
    await new Promise((r) => setTimeout(r, 15 + Math.random() * 25));
    await redis.sadd(`done:${queueName}`, (job.payload as { n: number }).n);
    await redis.incr(`runs:${queueName}`);
  },
  { concurrency: 4, visibilityMs: 600, pollMs: 20 },
);
worker.start();
process.on("SIGTERM", () => void worker.stop(2000).then(() => process.exit(0)));
console.log("ready");
