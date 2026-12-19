import http, { type Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createLogger } from "@busflow/observability";
import { TripStreamHub } from "../src/modules/realtime/hub";
import { tripChannel } from "../src/modules/realtime/events";
import { bearer } from "./helpers";
import { buildWorld, type World } from "./booking-world";
import { makeWorkers } from "./worker-world";
import { sleep, waitFor } from "./util";

let w: World;
let server: Server;
let port: number;
let workers: ReturnType<typeof makeWorkers>;
beforeAll(async () => {
  w = await buildWorld();
  server = http.createServer(w.ctx.app).listen(0);
  port = (server.address() as AddressInfo).port;
  workers = makeWorkers(w.ctx);
  workers.start();
});
afterAll(async () => {
  await workers.stop();
  server.closeAllConnections();
  server.close();
  await w.close();
});

interface Stream {
  events: { event: string; data: string }[];
  ended: Promise<void>;
  status: number;
  headers: http.IncomingHttpHeaders;
  close(): void;
}

/** A minimal SSE client over a real socket (what a browser's EventSource does). */
function openStream(path: string, headers: Record<string, string> = {}, p = port): Promise<Stream> {
  return new Promise((resolve, reject) => {
    const events: Stream["events"] = [];
    const req = http.get({ host: "127.0.0.1", port: p, path, headers }, (res) => {
      let buf = "";
      const ended = new Promise<void>((r) => res.on("close", r));
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => {
        buf += chunk;
        let i;
        while ((i = buf.indexOf("\n\n")) >= 0) {
          const block = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const ev = /^event: (.*)$/m.exec(block)?.[1];
          const data = /^data: (.*)$/m.exec(block)?.[1];
          if (ev) events.push({ event: ev, data: data ?? "" });
        }
      });
      resolve({ events, ended, status: res.statusCode ?? 0, headers: res.headers, close: () => req.destroy() });
    });
    req.on("error", (e) => {
      if ((e as NodeJS.ErrnoException).code !== "ECONNRESET") reject(e);
    });
  });
}

const changed = (s: Stream) => s.events.filter((e) => e.event === "changed").length;
const seatMap = async (tripId: string) => (await w.ctx.api().get(`/api/v1/search/trips/${tripId}/seat-map?from=${w.S[0]}&to=${w.S[4]}`)).body.seatMap.summary as { free: number; held: number; booked: number };

describe("live seat stream (SSE)", () => {
  it("opens a text/event-stream, greets, and rejects bad ids", async () => {
    const trip = await w.makeTrip();
    const s = await openStream(`/api/v1/stream/trips/${trip.id}`);
    expect(s.status).toBe(200);
    expect(s.headers["content-type"]).toMatch(/text\/event-stream/);
    expect(s.headers["cache-control"]).toMatch(/no-cache/);
    await waitFor(async () => s.events.some((e) => e.event === "hello"), 3000, "hello");
    s.close();
    const bad = await openStream(`/api/v1/stream/trips/not-an-id`);
    expect(bad.status).toBe(400);
    bad.close();
  });

  it("a hold is pushed to every viewer of that trip, and only to them", async () => {
    const a = await w.makeTrip();
    const b = await w.makeTrip();
    const [v1, v2, other] = await Promise.all([openStream(`/api/v1/stream/trips/${a.id}`), openStream(`/api/v1/stream/trips/${a.id}`), openStream(`/api/v1/stream/trips/${b.id}`)]);
    await sleep(100);
    const u = await w.passenger();
    await w.mustHold(u, a.id, 0, 4, [0]);
    await waitFor(async () => changed(v1) >= 1 && changed(v2) >= 1, 3000, "both viewers notified");
    await sleep(400);
    expect(changed(other)).toBe(0);
    [v1, v2, other].forEach((s) => s.close());
  });

  it("two browsers watch one seat go free -> held -> booked, live (the Phase 5 'done when')", async () => {
    const trip = await w.makeTrip();
    const watcher1 = await openStream(`/api/v1/stream/trips/${trip.id}`);
    const watcher2 = await openStream(`/api/v1/stream/trips/${trip.id}`);
    await sleep(100);
    expect(await seatMap(trip.id)).toMatchObject({ free: 4, held: 0, booked: 0 });

    const u = await w.passenger();
    const booking = await w.mustHold(u, trip.id, 0, 4, [0]);
    await waitFor(async () => changed(watcher1) >= 1 && changed(watcher2) >= 1, 3000, "held pushed");
    expect(await seatMap(trip.id)).toMatchObject({ free: 3, held: 1, booked: 0 }); // what a browser sees after refetching

    const before = changed(watcher1);
    const { orderId, amount } = await w.pay(u, booking.id);
    await w.capture(orderId, amount);
    await waitFor(async () => changed(watcher1) > before && (await seatMap(trip.id)).booked === 1, 5000, "booked pushed");
    expect(await seatMap(trip.id)).toMatchObject({ free: 3, held: 0, booked: 1 });
    await waitFor(async () => changed(watcher2) >= 2, 3000, "second viewer also notified"); // jittered delivery: not simultaneous

    const mid = changed(watcher1);
    await w.ctx.api().post(`/api/v1/bookings/${booking.id}/cancel`).set(bearer(u)); // seat freed again
    await waitFor(async () => changed(watcher1) > mid && (await seatMap(trip.id)).free === 4, 5000, "freed pushed");
    watcher1.close();
    watcher2.close();
  });

  it("coalesces a burst of changes into very few events per client", async () => {
    const trip = await w.makeTrip();
    const s = await openStream(`/api/v1/stream/trips/${trip.id}`);
    await sleep(100);
    for (let i = 0; i < 40; i++) w.ctx.services.realtime.tripChanged(trip.id);
    await sleep(700);
    expect(changed(s)).toBeGreaterThanOrEqual(1);
    expect(changed(s)).toBeLessThanOrEqual(4);
    expect(w.ctx.hub.stats().coalesced).toBeGreaterThan(20);
    s.close();
  });

  it("unsubscribes from Redis when the last viewer leaves (no traffic for trips nobody watches)", async () => {
    const trip = await w.makeTrip();
    const numsub = async () => Number((await w.ctx.redis.pubsub("NUMSUB", tripChannel(trip.id)))[1]);
    const s1 = await openStream(`/api/v1/stream/trips/${trip.id}`);
    const s2 = await openStream(`/api/v1/stream/trips/${trip.id}`);
    await waitFor(async () => (await numsub()) === 1, 3000, "one subscription for two viewers");
    s1.close();
    await sleep(200);
    expect(await numsub()).toBe(1);
    s2.close();
    await waitFor(async () => (await numsub()) === 0, 3000, "unsubscribed");
  });
});

/** A hub with tiny caps behind a throwaway Express app, to test admission control and slow-client handling. */
async function miniHub(opts: Partial<ConstructorParameters<typeof TripStreamHub>[2]>) {
  const hub = new TripStreamHub(() => w.ctx.redis.duplicate(), createLogger({ service: "t", level: "silent" }), {
    maxConnections: 100,
    maxPerIp: 100,
    heartbeatMs: 60_000,
    coalesceMs: 10,
    jitterMs: 0,
    maxBufferBytes: 64 * 1024,
    ...opts,
  });
  const app = express();
  app.get("/s/:id", (req, res) => {
    try {
      hub.attach(String(req.params.id), req, res);
    } catch (e) {
      res.status((e as { status?: number }).status ?? 500).json({ error: (e as Error).message });
    }
  });
  const srv = http.createServer(app).listen(0);
  return { hub, srv, port: (srv.address() as AddressInfo).port, stop: async () => { await hub.close(); srv.closeAllConnections(); srv.close(); } };
}

describe("stream admission control and backpressure", () => {
  it("caps connections per IP and in total with clear errors", async () => {
    const m = await miniHub({ maxPerIp: 2, maxConnections: 3 });
    const id = "6b0b30998f73518e89b5dee0";
    const ok = [await openStream(`/s/${id}`, {}, m.port), await openStream(`/s/${id}`, {}, m.port)];
    expect(ok.map((s) => s.status)).toEqual([200, 200]);
    const third = await openStream(`/s/${id}`, {}, m.port);
    expect(third.status).toBe(429); // same IP over its cap
    expect(m.hub.stats().rejected).toBe(1);
    [...ok, third].forEach((s) => s.close());
    await m.stop();

    const t = await miniHub({ maxPerIp: 99, maxConnections: 1 });
    const one = await openStream(`/s/${id}`, {}, t.port);
    expect((await openStream(`/s/${id}`, {}, t.port)).status).toBe(503); // process-wide cap
    one.close();
    await t.stop();
  });

  it("drops a client whose socket buffer is backed up instead of letting memory grow", async () => {
    const m = await miniHub({ maxBufferBytes: 10 });
    const id = "6b0b30998f73518e89b5dee1";
    const s = await openStream(`/s/${id}`, {}, m.port);
    await waitFor(async () => Number((await w.ctx.redis.pubsub("NUMSUB", tripChannel(id)))[1]) === 1, 3000, "subscribed");
    // Simulate a stuck peer: make the server-side response report a large unflushed buffer.
    const holder = (m.hub as unknown as { clients: Map<string, Set<{ res: { writableLength: number } }>> }).clients.get(id)!;
    for (const c of holder) Object.defineProperty(c.res, "writableLength", { value: 1_000_000 });
    await w.ctx.redis.publish(tripChannel(id), "x");
    await s.ended; // the server hung up on it
    expect(m.hub.stats().droppedSlow).toBe(1);
    await waitFor(async () => m.hub.stats().connections === 0, 2000, "client detached");
    await m.stop();
  });

  it("closes every stream on shutdown so server.close() can finish", async () => {
    const m = await miniHub({});
    const id = "6b0b30998f73518e89b5dee2";
    const s = await openStream(`/s/${id}`, {}, m.port);
    await sleep(50);
    await m.hub.close();
    await s.ended;
    expect((await openStream(`/s/${id}`, {}, m.port)).status).toBe(503); // refuses new streams while closing
    await m.stop();
  });
});
