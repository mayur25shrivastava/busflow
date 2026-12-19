import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import { api, type Page } from "../api";
import { ErrorNote, Field, StateChip } from "../components/ui";
import { dateTime } from "../format";
import { useLiveSeatMap } from "../hooks";

interface RouteDto { id: string; name: string; stops: { stopId?: string; id?: string; name?: string; city?: string }[] }
interface BusDto { id: string; regNo: string; name?: string; seatCount: number }
interface TripDto {
  id: string; routeId: string; busId: string; departureAt: string; status: string; segmentPrices: number[];
  waitingRoom: { enabled: boolean; maxActive: number };
}
const sid = (s: RouteDto["stops"][number]) => (s.stopId ?? s.id ?? "") as string;

/** Live occupancy for one trip across its whole route, driven by the same SSE stream passengers watch. */
function Occupancy({ trip, route }: { trip: TripDto; route: RouteDto }) {
  const first = sid(route.stops[0]!);
  const last = sid(route.stops[route.stops.length - 1]!);
  const { seatMap, status } = useLiveSeatMap(trip.id, first, last);
  if (!seatMap) return <span className="muted">…</span>;
  const { free, held, booked, total } = seatMap.summary;
  return (
    <span data-testid="occupancy" title={status === "live" ? "live" : "reconnecting"}>
      <strong>{booked}</strong> booked · {held} held · {free} free / {total} <span className={status === "live" ? "ok" : "warn"}>●</span>
    </span>
  );
}

export function OperatorPage() {
  const [trips, setTrips] = useState<TripDto[]>([]);
  const [routes, setRoutes] = useState<RouteDto[]>([]);
  const [buses, setBuses] = useState<BusDto[]>([]);
  const [error, setError] = useState<unknown>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const routeById = useMemo(() => new Map(routes.map((r) => [r.id, r])), [routes]);
  const busById = useMemo(() => new Map(buses.map((b) => [b.id, b])), [buses]);

  const load = useCallback(async () => {
    try {
      const [t, r, b] = await Promise.all([api<Page<TripDto>>("/trips?limit=50"), api<Page<RouteDto>>("/routes?limit=100"), api<Page<BusDto>>("/buses?limit=100")]);
      setTrips(t.items);
      setRoutes(r.items);
      setBuses(b.items);
    } catch (e) {
      setError(e);
    }
  }, []);
  useEffect(() => void load(), [load]);

  const act = async (id: string, fn: () => Promise<unknown>) => {
    setBusyId(id);
    setError(null);
    try {
      await fn();
      await load();
    } catch (e) {
      setError(e);
    } finally {
      setBusyId(null);
    }
  };

  return (
    <>
      <h1>Operator dashboard</h1>
      <ErrorNote error={error} />
      <CreateTrip routes={routes} buses={buses} onCreated={load} onError={setError} />
      <h2>Your trips</h2>
      {trips.length === 0 ? <p className="muted">No trips yet.</p> : (
        <div className="table-wrap">
          <table>
            <thead><tr><th>Departure</th><th>Route / bus</th><th>Status</th><th>Seats (live)</th><th>Waiting room</th><th /></tr></thead>
            <tbody>
              {trips.map((t) => {
                const route = routeById.get(t.routeId);
                return (
                  <tr key={t.id} data-testid="trip-row">
                    <td>{dateTime(t.departureAt)}</td>
                    <td>{route?.name ?? "…"}<div className="muted small">{busById.get(t.busId)?.regNo}</div></td>
                    <td><StateChip state={t.status} /></td>
                    <td>{route && t.status === "SCHEDULED" ? <Occupancy trip={t} route={route} /> : "—"}</td>
                    <td>
                      {t.status === "SCHEDULED" && (
                        <label className="inline-check">
                          <input type="checkbox" checked={t.waitingRoom.enabled} disabled={busyId === t.id}
                            onChange={(e) => void act(t.id, () => api(`/trips/${t.id}/waiting-room`, { method: "PUT", body: { enabled: e.target.checked, maxActive: t.waitingRoom.maxActive || 50 } }))} />
                          {t.waitingRoom.enabled ? `on (max ${t.waitingRoom.maxActive})` : "off"}
                        </label>
                      )}
                    </td>
                    <td>
                      {t.status !== "CANCELLED" && (
                        <button disabled={busyId === t.id} onClick={() => window.confirm("Cancel this trip? Every booking is cancelled and paid tickets are refunded in full.") && void act(t.id, () => api(`/trips/${t.id}/cancel`, { method: "POST" }))}>Cancel trip</button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}

function CreateTrip({ routes, buses, onCreated, onError }: { routes: RouteDto[]; buses: BusDto[]; onCreated: () => Promise<void>; onError: (e: unknown) => void }) {
  const [routeId, setRouteId] = useState("");
  const [busId, setBusId] = useState("");
  const [departureAt, setDepartureAt] = useState("");
  const [prices, setPrices] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const route = routes.find((r) => r.id === routeId);
  const segments = route ? route.stops.length - 1 : 0;

  const pickRoute = (id: string) => {
    setRouteId(id);
    const r = routes.find((x) => x.id === id);
    setPrices(r ? Array.from({ length: r.stops.length - 1 }, () => "") : []);
  };
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      await api("/trips", { body: { routeId, busId, departureAt: new Date(departureAt).toISOString(), segmentPrices: prices.map((p) => Math.round(Number(p) * 100)) } });
      setDepartureAt("");
      await onCreated();
    } catch (err) {
      onError(err);
    } finally {
      setBusy(false);
    }
  };
  return (
    <details className="card">
      <summary>Schedule a trip</summary>
      <form onSubmit={(e) => void submit(e)} className="stack">
        <Field label="Route"><select required value={routeId} onChange={(e) => pickRoute(e.target.value)}><option value="" disabled>Choose</option>{routes.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}</select></Field>
        <Field label="Bus"><select required value={busId} onChange={(e) => setBusId(e.target.value)}><option value="" disabled>Choose</option>{buses.map((b) => <option key={b.id} value={b.id}>{b.regNo} ({b.seatCount} seats)</option>)}</select></Field>
        <Field label="Departure"><input type="datetime-local" required value={departureAt} onChange={(e) => setDepartureAt(e.target.value)} /></Field>
        {segments > 0 && (
          <fieldset>
            <legend>Price per segment (₹)</legend>
            {prices.map((p, i) => (
              <label key={i} className="field inline"><span>{route!.stops[i]?.name ?? `Stop ${i + 1}`} → {route!.stops[i + 1]?.name ?? `Stop ${i + 2}`}</span>
                <input type="number" min="1" step="1" required value={p} onChange={(e) => setPrices((cur) => cur.map((x, j) => (j === i ? e.target.value : x)))} />
              </label>
            ))}
          </fieldset>
        )}
        <button className="primary" disabled={busy || !routeId || !busId}>{busy ? "Scheduling…" : "Schedule trip"}</button>
      </form>
    </details>
  );
}
