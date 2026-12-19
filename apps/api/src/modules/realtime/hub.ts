import type { Request, Response } from "express";
import type { Redis } from "ioredis";
import type { Logger } from "@busflow/observability";
import { ERROR_CODES } from "@busflow/shared";
import { AppError } from "../../errors";
import { clientIp } from "../ratelimit/limiter";
import { tripChannel } from "./events";

export interface HubOptions {
  /** Hard cap on open streams in this process (admission control). */
  maxConnections: number;
  /** Cap per client IP, so one browser tab loop or script cannot take every slot. */
  maxPerIp: number;
  /** Comment line sent this often so proxies and browsers keep the connection open and dead peers are detected. */
  heartbeatMs: number;
  /** Changes arriving within this window are delivered as ONE event per client. */
  coalesceMs: number;
  /** Random extra delay (0..jitterMs) per client so N clients do not all refetch in the same millisecond. */
  jitterMs: number;
  /** A client that cannot drain this many buffered bytes is dropped; it reconnects and refetches a snapshot. */
  maxBufferBytes: number;
}

export const DEFAULT_HUB_OPTIONS: HubOptions = {
  maxConnections: 5000,
  maxPerIp: 20,
  heartbeatMs: 15_000,
  coalesceMs: 150,
  jitterMs: 100,
  maxBufferBytes: 64 * 1024,
};

interface Client {
  res: Response;
  ip: string;
  tripId: string;
  pending: NodeJS.Timeout | undefined;
  heartbeat: NodeJS.Timeout;
}

/**
 * Server-Sent Events fan-out for seat changes.
 *
 * One Redis SUBSCRIBE connection per process, reference-counted per trip (subscribe on the first viewer, unsubscribe on
 * the last), so Redis only sends this process traffic for trips somebody here is looking at. Every API instance does the
 * same, so it scales horizontally without sticky sessions.
 *
 * Why SSE and not WebSocket/Socket.IO: updates flow one way (server to browser), SSE is plain HTTP (works with the
 * existing auth/CORS/rate-limit middleware and proxies) and the browser reconnects by itself. Cost: one open connection
 * per viewer, no client-to-server channel (not needed: actions are normal REST calls), ~6 connections per browser
 * per host on HTTP/1.1.
 *
 * BACKPRESSURE, three layers: (1) coalescing: a burst of N changes becomes one event per client; (2) a slow client whose
 * socket buffer passes `maxBufferBytes` is dropped rather than letting memory grow (safe, see events.ts: it just refetches);
 * (3) connection caps in total and per IP are enforced at connect time.
 */
export class TripStreamHub {
  private readonly clients = new Map<string, Set<Client>>();
  private subscriber: Redis | undefined;
  private total = 0;
  private perIp = new Map<string, number>();
  private closed = false;
  readonly counters = { opened: 0, delivered: 0, coalesced: 0, droppedSlow: 0, rejected: 0, messages: 0 };

  constructor(
    private readonly makeSubscriber: () => Redis,
    private readonly log: Logger,
    private readonly opts: HubOptions = DEFAULT_HUB_OPTIONS,
  ) {}

  stats() {
    return { connections: this.total, trips: this.clients.size, ...this.counters };
  }

  private sub(): Redis {
    if (!this.subscriber) {
      this.subscriber = this.makeSubscriber();
      this.subscriber.on("message", (channel: string) => this.onMessage(channel));
      // After a reconnect Redis forgets subscriptions; ioredis re-subscribes automatically. Messages missed while
      // disconnected are covered by the browser refetching on its next event or reconnect.
    }
    return this.subscriber;
  }

  /** Attach an HTTP response as an SSE stream for `tripId`. Throws a 429/503 AppError if over a cap. */
  attach(tripId: string, req: Request, res: Response): void {
    const ip = clientIp(req);
    if (this.closed) throw new AppError(503, ERROR_CODES.SERVICE_UNAVAILABLE, "Server is shutting down");
    if (this.total >= this.opts.maxConnections) {
      this.counters.rejected++;
      throw new AppError(503, ERROR_CODES.SERVICE_UNAVAILABLE, "Too many live connections; try again shortly");
    }
    if ((this.perIp.get(ip) ?? 0) >= this.opts.maxPerIp) {
      this.counters.rejected++;
      throw new AppError(429, ERROR_CODES.RATE_LIMITED, "Too many live connections from your address");
    }

    res.status(200).set({
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no", // tell nginx not to buffer the stream
    });
    res.flushHeaders();
    res.write(`retry: 2000\n\nevent: hello\ndata: ${JSON.stringify({ tripId, at: Date.now() })}\n\n`);

    const client: Client = {
      res,
      ip,
      tripId,
      pending: undefined,
      heartbeat: setInterval(() => this.write(client, ": ping\n\n"), this.opts.heartbeatMs),
    };
    client.heartbeat.unref();
    let set = this.clients.get(tripId);
    if (!set) {
      set = new Set();
      this.clients.set(tripId, set);
      this.sub().subscribe(tripChannel(tripId)).catch((err: Error) => this.log.warn({ err: err.message, tripId }, "realtime subscribe failed"));
    }
    set.add(client);
    this.total++;
    this.perIp.set(ip, (this.perIp.get(ip) ?? 0) + 1);
    this.counters.opened++;

    res.on("close", () => this.detach(client));
  }

  private onMessage(channel: string): void {
    this.counters.messages++;
    const tripId = channel.slice("rt:trip:".length);
    const set = this.clients.get(tripId);
    if (!set) return;
    for (const client of set) {
      if (client.pending) {
        this.counters.coalesced++; // already scheduled: this change rides on the pending event
        continue;
      }
      client.pending = setTimeout(() => {
        client.pending = undefined;
        if (this.write(client, `event: changed\ndata: ${JSON.stringify({ tripId, at: Date.now() })}\n\n`)) this.counters.delivered++;
      }, this.opts.coalesceMs + Math.random() * this.opts.jitterMs);
    }
  }

  /** Write, or drop the client if its socket is backed up. */
  private write(client: Client, chunk: string): boolean {
    const { res } = client;
    if (res.destroyed || res.writableEnded) return false;
    if (res.writableLength > this.opts.maxBufferBytes) {
      this.counters.droppedSlow++;
      this.log.warn({ tripId: client.tripId, buffered: res.writableLength }, "dropping slow stream client");
      res.destroy();
      return false;
    }
    res.write(chunk);
    return true;
  }

  private detach(client: Client): void {
    clearInterval(client.heartbeat);
    if (client.pending) clearTimeout(client.pending);
    const set = this.clients.get(client.tripId);
    if (!set?.delete(client)) return;
    this.total--;
    const n = (this.perIp.get(client.ip) ?? 1) - 1;
    if (n <= 0) this.perIp.delete(client.ip);
    else this.perIp.set(client.ip, n);
    if (set.size === 0) {
      this.clients.delete(client.tripId);
      this.subscriber?.unsubscribe(tripChannel(client.tripId)).catch(() => undefined);
    }
  }

  /** End every stream (graceful shutdown: otherwise `server.close()` waits for them forever) and drop the subscriber. */
  async close(): Promise<void> {
    this.closed = true;
    for (const set of [...this.clients.values()]) for (const c of [...set]) c.res.end();
    this.subscriber?.disconnect();
    this.subscriber = undefined;
  }
}
