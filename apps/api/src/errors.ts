import { ERROR_CODES, type ErrorCode } from "@busflow/shared";

/**
 * An error that is safe to show to the client. Anything that is NOT an AppError is treated as
 * a bug: it is logged in full but the client only sees a generic 500 (see errorHandler.ts).
 */
export class AppError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: ErrorCode,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = "AppError";
  }
}

export const badRequest = (message: string, details?: unknown) =>
  new AppError(400, ERROR_CODES.VALIDATION_ERROR, message, details);
export const unauthenticated = (message = "Authentication required", code: ErrorCode = ERROR_CODES.UNAUTHENTICATED) =>
  new AppError(401, code, message);
export const forbidden = (message = "You do not have permission to do this") =>
  new AppError(403, ERROR_CODES.FORBIDDEN, message);
export const notFound = (what: string) => new AppError(404, ERROR_CODES.NOT_FOUND, `${what} not found`);
export const conflict = (code: ErrorCode, message: string, details?: unknown) =>
  new AppError(409, code, message, details);
export const serviceUnavailable = (message: string) => new AppError(503, ERROR_CODES.SERVICE_UNAVAILABLE, message);
