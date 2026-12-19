import { useCallback, useEffect, useRef, useState } from "react";
import { api, ApiError, type SeatMap } from "./api";

/** Re-render every `ms` and return Date.now(): drives countdowns. */
export function useNow(ms = 1000): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

export type LiveStatus = "connecting" | "live" | "reconnecting";

/**
 * The seat map of a trip, kept fresh by the server's SSE stream.
 *
 * The stream carries no seat data, only "changed": every event triggers a refetch of the REST seat map (the single
 * source of truth), so a missed or duplicated event can never leave the screen wrong. EventSource reconnects by
 * itself; the server's `hello` event on every (re)connect triggers a refetch too, which repairs anything missed in
 * the gap. Refetches are coalesced so a burst of events costs one request.
 */
export function useLiveSeatMap(tripId: string, from: string, to: string) {
  const [seatMap, setSeatMap] = useState<SeatMap | null>(null);
  const [error, setError] = useState<ApiError | null>(null);
  const [status, setStatus] = useState<LiveStatus>("connecting");
  const inflight = useRef(false);
  const again = useRef(false);

  const load = useCallback(async () => {
    if (inflight.current) {
      again.current = true; // a change arrived mid-fetch: fetch once more afterwards
      return;
    }
    inflight.current = true;
    try {
      const r = await api<{ seatMap: SeatMap }>(`/search/trips/${tripId}/seat-map?from=${from}&to=${to}`, { anonymous: true });
      setSeatMap(r.seatMap);
      setError(null);
    } catch (e) {
      if (e instanceof ApiError) setError(e);
    } finally {
      inflight.current = false;
      if (again.current) {
        again.current = false;
        void load();
      }
    }
  }, [tripId, from, to]);

  useEffect(() => {
    void load();
    const es = new EventSource(`/api/v1/stream/trips/${tripId}`);
    es.addEventListener("hello", () => {
      setStatus("live");
      void load();
    });
    es.addEventListener("changed", () => void load());
    es.onerror = () => setStatus("reconnecting");
    return () => es.close();
  }, [tripId, load]);

  return { seatMap, error, status, reload: load };
}
