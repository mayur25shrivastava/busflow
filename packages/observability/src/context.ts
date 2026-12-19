import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";

/**
 * Per-request context carried through async calls without threading it through every function.
 * The logger reads it (see logger.ts), so every log line emitted while handling a request, and
 * later while a worker handles a job spawned from it, carries the same correlationId.
 */
export interface RequestContext {
  correlationId: string;
  userId?: string;
}

const storage = new AsyncLocalStorage<RequestContext>();

export function runWithContext<T>(ctx: RequestContext, fn: () => T): T {
  return storage.run(ctx, fn);
}

export function getContext(): RequestContext | undefined {
  return storage.getStore();
}

export function getCorrelationId(): string | undefined {
  return storage.getStore()?.correlationId;
}

/** Attach details learned mid-request (e.g. the authenticated user) to the current context. */
export function setContextUser(userId: string): void {
  const ctx = storage.getStore();
  if (ctx) ctx.userId = userId;
}

// Accept caller-supplied ids only if they are short and boring; they end up in logs and headers.
const SAFE_ID = /^[A-Za-z0-9._-]{8,64}$/;

export function resolveCorrelationId(incoming: string | undefined): string {
  return incoming && SAFE_ID.test(incoming) ? incoming : randomUUID();
}
