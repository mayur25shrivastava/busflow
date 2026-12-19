import { Link } from "react-router-dom";
import { api, type Booking, type Page } from "../api";
import { dateTime, rupees } from "../format";
import { useStops } from "../stops";
import { Badge, bookingTone, Empty, ErrorNote, useAction, useLoad } from "../components/ui";

export default function Bookings() {
  const { byId } = useStops();
  const { data, error, loading, reload } = useLoad(() => api<Page<Booking>>("/bookings?limit=50"), [], 10_000);
  const cancel = useAction(async (b: Booking) => {
    if (!confirm(b.state === "CONFIRMED" ? "Cancel this booking? The refund depends on how close departure is." : "Release these seats?")) return;
    await api(`/bookings/${b.id}/cancel`, { method: "POST" });
    reload();
  });
  if (loading) return <p className="muted">Loading…</p>;
  const items = data?.items ?? [];
  return (
    <div>
      <h1>My bookings</h1>
      <ErrorNote error={error ?? cancel.error} />
      {items.length === 0 && <Empty>No bookings yet. <Link to="/">Find a bus</Link>.</Empty>}
      <ul className="stack">
        {items.map((b) => (
          <li key={b.id} className="card booking" data-testid="booking" data-state={b.state}>
            <div>
              <strong>{byId.get(b.fromStopId)?.name ?? "…"} → {byId.get(b.toStopId)?.name ?? "…"}</strong>
              <div className="muted">Departs {dateTime(b.boardingAt)} · {b.seatIndexes.length} seat{b.seatIndexes.length === 1 ? "" : "s"} · {rupees(b.amount)}</div>
              {b.refundAmount ? <div className="muted">Refund {rupees(b.refundAmount)}</div> : null}
            </div>
            <div className="actions">
              <Badge tone={bookingTone(b.state)}>{b.state === "HELD" ? "Seats held" : b.state.replace("_", " ").toLowerCase()}</Badge>
              {b.state === "HELD" && (
                <Link className="primary linkbtn" to={`/trips/${b.tripId}?from=${b.fromStopId}&to=${b.toStopId}&offer=${b.id}`}>Continue</Link>
              )}
              {(b.state === "HELD" || b.state === "CONFIRMED") && (
                <button type="button" className="ghost" disabled={cancel.busy} onClick={() => void cancel.run(b)}>Cancel</button>
              )}
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}
