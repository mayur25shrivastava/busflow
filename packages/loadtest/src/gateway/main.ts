import { MockGateway } from "./server";

/** Run the mock gateway as its own process:  GATEWAY_PORT=4200 WEBHOOK_URL=... WEBHOOK_SECRET=... pnpm --filter @busflow/loadtest gateway */
async function main() {
  const secret = process.env.WEBHOOK_SECRET;
  if (!secret) throw new Error("WEBHOOK_SECRET is required (the same value the API uses)");
  const gw = new MockGateway({
    port: Number(process.env.GATEWAY_PORT ?? 4200),
    webhookUrl: process.env.WEBHOOK_URL ?? "http://127.0.0.1:4000/api/v1/webhooks/payments",
    webhookSecret: secret,
    seed: Number(process.env.SEED ?? 1),
    ...(process.env.MAX_ATTEMPTS ? { maxAttempts: Number(process.env.MAX_ATTEMPTS) } : {}),
  });
  const port = await gw.listen();
  console.log(JSON.stringify({ msg: "mock gateway listening", port }));
  const stop = () => void gw.close().then(() => process.exit(0));
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

void main();
