import type { ErrorRequestHandler, RequestHandler } from "express";
import { ZodError } from "zod";
import { ERROR_CODES } from "@busflow/shared";
import type { Logger } from "@busflow/observability";
import { AppError } from "../errors";

interface Body {
  error: { code: string; message: string; details?: unknown; requestId: string };
}

function isMongoDuplicateKey(err: unknown): err is { code: number; keyPattern?: Record<string, unknown> } {
  return typeof err === "object" && err !== null && (err as { code?: unknown }).code === 11000;
}

export const notFoundHandler: RequestHandler = (req, res) => {
  const body: Body = {
    error: { code: ERROR_CODES.NOT_FOUND, message: `Route ${req.method} ${req.path} not found`, requestId: req.correlationId },
  };
  res.status(404).json(body);
};

/**
 * One place that turns every failure into the same JSON shape:
 *   { error: { code, message, details?, requestId } }
 * Known errors map to 4xx. Anything unexpected is logged with its stack but the client only
 * gets a generic 500, so internals never leak.
 */
export function errorHandler(log: Logger): ErrorRequestHandler {
  return (err, req, res, _next) => {
    const requestId = req.correlationId;
    let status = 500;
    let body: Body = { error: { code: ERROR_CODES.INTERNAL_ERROR, message: "Internal server error", requestId } };

    if (err instanceof AppError) {
      status = err.status;
      body = { error: { code: err.code, message: err.message, requestId, ...(err.details !== undefined ? { details: err.details } : {}) } };
    } else if (err instanceof ZodError) {
      status = 400;
      body = {
        error: {
          code: ERROR_CODES.VALIDATION_ERROR,
          message: "Request validation failed",
          requestId,
          details: err.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
        },
      };
    } else if (isMongoDuplicateKey(err)) {
      // A unique index rejected a write that raced past our application-level check.
      status = 409;
      body = { error: { code: ERROR_CODES.CONFLICT, message: "A record with these unique values already exists", requestId } };
    } else if ((err as { type?: string })?.type === "entity.parse.failed") {
      status = 400;
      body = { error: { code: ERROR_CODES.VALIDATION_ERROR, message: "Request body is not valid JSON", requestId } };
    } else if ((err as { type?: string })?.type === "entity.too.large") {
      status = 413;
      body = { error: { code: ERROR_CODES.VALIDATION_ERROR, message: "Request body too large", requestId } };
    }

    if (status >= 500) log.error({ err, correlationId: requestId, method: req.method, path: req.path }, "unhandled error");
    else log.debug({ code: body.error.code, correlationId: requestId }, "request rejected");

    res.status(status).json(body);
  };
}
