import type { NextFunction, Request, RequestHandler, Response } from "express";
import jwt from "jsonwebtoken";
import { ERROR_CODES, type Role } from "@busflow/shared";
import { setContextUser } from "@busflow/observability";
import { forbidden, unauthenticated } from "../errors";

export interface AuthUser {
  id: string;
  role: Role;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      auth?: AuthUser;
    }
  }
}

/**
 * Verifies the access token (stateless: no DB lookup per request, which is what makes JWTs
 * cheap). Trade-off: a deactivated user or changed role takes effect when the access token
 * expires (default 15 min); refresh tokens ARE checked against the DB, so it cannot be extended.
 */
export function requireAuth(secret: string): RequestHandler {
  return (req: Request, _res: Response, next: NextFunction) => {
    const header = req.header("authorization");
    const match = header?.match(/^Bearer (.+)$/i);
    if (!match?.[1]) throw unauthenticated("Missing bearer token");
    try {
      // Pin the algorithm: never let the token's own header choose how it is verified.
      const payload = jwt.verify(match[1], secret, { algorithms: ["HS256"] });
      if (typeof payload === "string" || typeof payload.sub !== "string" || typeof payload.role !== "string") {
        throw unauthenticated("Malformed token");
      }
      req.auth = { id: payload.sub, role: payload.role as Role };
      setContextUser(payload.sub);
      next();
    } catch (err) {
      if (err instanceof jwt.TokenExpiredError) throw unauthenticated("Access token expired", ERROR_CODES.TOKEN_EXPIRED);
      if (err instanceof jwt.JsonWebTokenError) throw unauthenticated("Invalid access token");
      throw err;
    }
  };
}

/** Allow only the listed roles. Must run after requireAuth. */
export function requireRole(...roles: Role[]): RequestHandler {
  return (req: Request, _res: Response, next: NextFunction) => {
    if (!req.auth) throw unauthenticated();
    if (!roles.includes(req.auth.role)) throw forbidden();
    next();
  };
}

/** The authenticated user of the current request (use inside handlers behind requireAuth). */
export function currentUser(req: Request): AuthUser {
  if (!req.auth) throw unauthenticated();
  return req.auth;
}
