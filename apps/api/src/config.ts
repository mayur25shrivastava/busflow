import { z } from "zod";

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().min(0).max(65535).default(4000),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
  MONGO_URL: z.string().min(1).default("mongodb://127.0.0.1:27017/busflow"),
  REDIS_URL: z.string().min(1).default("redis://127.0.0.1:6379"),
  JWT_ACCESS_SECRET: z.string().min(32, "JWT_ACCESS_SECRET must be at least 32 characters"),
  ACCESS_TOKEN_TTL_SECONDS: z.coerce.number().int().min(30).default(900),
  REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().min(1).default(30),
  BCRYPT_ROUNDS: z.coerce.number().int().min(4).max(15).default(10),
  ADMIN_EMAIL: z.string().email().optional(),
  ADMIN_PASSWORD: z.string().min(8).max(72).optional(),
  /** How long a seat hold lasts before it is released (the roadmap's "about 5 minutes"). */
  HOLD_TTL_SECONDS: z.coerce.number().int().min(1).default(300),
  /** Once payment starts, the hold is extended to this long from that moment. */
  PAYMENT_WINDOW_SECONDS: z.coerce.number().int().min(1).default(600),
  /** "mock" = in-process stand-in (tests, local dev). "http" = an external gateway service (the load-test mock gateway). */
  /** How long an order may stay unpaid before reconciliation first asks the provider about it (then 2x, 4x, ...). */
  PAYMENT_RECONCILE_AFTER_SECONDS: z.coerce.number().int().min(1).default(120),
  PAYMENT_PROVIDER: z.enum(["mock", "http"]).default("mock"),
  GATEWAY_URL: z.string().url().default("http://127.0.0.1:4200"),
  GATEWAY_TIMEOUT_MS: z.coerce.number().int().min(100).default(3000),
  /** Shared secret used to sign and verify payment-gateway webhooks (HMAC-SHA256). */
  WEBHOOK_SECRET: z.string().min(16, "WEBHOOK_SECRET must be at least 16 characters"),
  /** Safety-net maintenance (expire lapsed holds, retry refunds, kick the waitlist) every N seconds; 0 disables it. */
  SWEEP_INTERVAL_SECONDS: z.coerce.number().int().min(0).default(15),
  /** How long a waitlist offer (a held booking) stays payable. */
  OFFER_TTL_SECONDS: z.coerce.number().int().min(1).default(600),
  /** Jobs one worker process runs at the same time. */
  WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(100).default(5),
  /** How long a claimed job stays invisible before it is presumed lost and re-delivered. */
  QUEUE_VISIBILITY_SECONDS: z.coerce.number().int().min(1).default(30),
  /** How often the outbox relay looks for new events. */
  OUTBOX_POLL_MS: z.coerce.number().int().min(10).default(500),
  /** Run the workers inside the API process (handy for local dev); production runs a separate worker. */
  WORKERS_IN_API: z.enum(["true", "false"]).default("false").transform((v) => v === "true"),
  /** How long an admission from the waiting room lasts before the slot goes to the next person. */
  WAITING_ROOM_ADMISSION_SECONDS: z.coerce.number().int().min(1).default(600),
  /** A queued user who has not polled for this long is dropped from the line. */
  WAITING_ROOM_STALE_SECONDS: z.coerce.number().int().min(1).default(20),
  /** Token-bucket rate limiting (per IP and per user). Tests turn it off except where they test it. */
  RATE_LIMIT_ENABLED: z.enum(["true", "false"]).default("true").transform((v) => v === "true"),
  /**
   * GET /metrics (Prometheus). If set, requests must send `Authorization: Bearer <token>`.
   * In production with NO token the endpoint is not served at all (metrics reveal traffic shape and internals).
   */
  METRICS_TOKEN: z.string().min(16).optional(),
  /** Number of reverse-proxy hops to trust for X-Forwarded-For (0 = use the socket address). */
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(5).default(0),
  CORS_ORIGINS: z
    .string()
    .default("")
    .transform((v) => v.split(",").map((s) => s.trim()).filter(Boolean)),
});

export type Config = z.infer<typeof envSchema>;

/** Parse and validate environment variables once, failing fast with a readable message. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  // An empty value means "not set". docker-compose's `${VAR:-}` (and many .env files) pass "" for unset optional
  // settings, which would otherwise fail validation of e.g. ADMIN_EMAIL or METRICS_TOKEN.
  const present = Object.fromEntries(Object.entries(env).filter(([, v]) => v !== ""));
  const parsed = envSchema.safeParse(present);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => `  - ${i.path.join(".")}: ${i.message}`).join("\n");
    throw new Error(`Invalid environment configuration:\n${problems}`);
  }
  const config = parsed.data;
  // Half-configured bootstrap admin is almost certainly a mistake.
  if (Boolean(config.ADMIN_EMAIL) !== Boolean(config.ADMIN_PASSWORD)) {
    throw new Error("Invalid environment configuration:\n  - set both ADMIN_EMAIL and ADMIN_PASSWORD, or neither");
  }
  return config;
}
