import pino, { type Logger, type LoggerOptions } from "pino";
import { getContext } from "./context";

export interface LoggerConfig {
  service: string;
  level: string;
  /** Pretty output is deliberately not built in: pipe JSON through `pino-pretty` locally if wanted. */
  destination?: pino.DestinationStream;
}

export function createLogger(config: LoggerConfig): Logger {
  const options: LoggerOptions = {
    level: config.level,
    base: { service: config.service },
    timestamp: pino.stdTimeFunctions.isoTime,
    // mixin runs on every log call: this is what stamps correlationId/userId onto each line.
    mixin() {
      const ctx = getContext();
      return ctx ? { correlationId: ctx.correlationId, ...(ctx.userId ? { userId: ctx.userId } : {}) } : {};
    },
    // Never log credentials, even by accident when a whole request/body object is logged.
    redact: {
      paths: [
        "req.headers.authorization",
        "req.headers.cookie",
        "*.password",
        "*.refreshToken",
        "*.accessToken",
        "password",
        "refreshToken",
      ],
      censor: "[redacted]",
    },
  };
  return config.destination ? pino(options, config.destination) : pino(options);
}

export type { Logger };
