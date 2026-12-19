import type { NextFunction, Request, Response } from "express";
import { resolveCorrelationId, runWithContext, type Logger } from "@busflow/observability";

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      correlationId: string;
    }
  }
}

/**
 * Step 1 (before body parsing): pick the correlation id, echo it in the response header, and
 * write one access-log line per request when the response finishes.
 */
export function correlationId(log: Logger) {
  return (req: Request, res: Response, next: NextFunction) => {
    const id = resolveCorrelationId(req.header("x-request-id"));
    req.correlationId = id;
    res.setHeader("X-Request-Id", id);
    const startedAt = process.hrtime.bigint();
    res.on("finish", () => {
      const ms = Number(process.hrtime.bigint() - startedAt) / 1e6;
      // `/health` and `/ready` are polled constantly; log them at debug to keep logs useful.
      const level = req.path === "/health" || req.path === "/ready" ? "debug" : "info";
      log[level](
        { correlationId: id, method: req.method, path: req.originalUrl.split("?")[0], status: res.statusCode, ms: Math.round(ms * 10) / 10 },
        "request completed",
      );
    });
    next();
  };
}

/**
 * Step 2 (AFTER body parsing): open the AsyncLocalStorage context for the handlers.
 *
 * This must come after express.json(): body-parser calls next() from inside a socket 'end'
 * event callback, and AsyncLocalStorage context does not survive that hop. Entering the
 * context here, after the hop, means every handler and every awaited call below it sees it.
 */
export function enterContext() {
  return (req: Request, _res: Response, next: NextFunction) => {
    runWithContext({ correlationId: req.correlationId }, () => next());
  };
}
