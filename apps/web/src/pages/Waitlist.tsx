import { Link } from "react-router-dom";
import { api, type Booking, type WaitlistEntry } from "../api";
import { clock, dateTime, rupees } from "../format";
import { useNow } from "../hooks";
import { useStops } from "../stops";
import { Badge, Empty, ErrorNote, useAction, useLoad } from "../components/ui";

const TONE = { WAITING: "info", OFFERED: "ok", CONVERTED: "ok", EXPIRED: "muted", CANCELLED: "muted" } as const;

export default function Waitlist() {
  const { byId } = useStops();
  const now = useNow();
  const { data, error, loading, reload } = useLoad(() => api<{ items: WaitlistEntry[] }>("/waitlist"), [], 5000);
  const leave = useAction(async (e: WaitlistEntry) => {
    await api(`/waitlist/${e.id}`, { method: "DELETE" });
    reload();
  });
  if (loading) return <p className="muted">Loading…</p>;
  const items = data?.items ?? [];
  return (
    <div>
      <h1>Waitlist</h1>
      <ErrorNote error={error ?? leave.error} />
      {items.length === 0 && <Empty>You are not on any waitlist. When a bus is sold out you can join its waitlist from the seat screen.</Empty>}
      <ul className="stack">
        {items.map((e) => {
          const left = e.offerExpiresAt ? new Date(e.offerExpiresAt).getTime() - now : 0;
          return (
            <li key={e.id} className="card booking" data-testid="waitlist-entry" data-state={e.state}>
              <div>
                <strong>{byId.get(e.fromStopId)?.name ?? "…"} → {byId.get(e.toStopId)?.name ?? "…"}</strong>
                <div className="muted">{e.seatCount} seat{e.seatCount === 1 ? "" : "s"}{e.state === "WAITING" && e.position ? ` · #${e.position} in line` : ""}</div>
                {e.state === "OFFERED" && <div className="note ok">Seats are held for you for {clock(left)}. Pay before the timer ends.</div>}
              </div>
              <div className="actions">
                <Badge tone={TONE[e.state]}>{e.state === "OFFERED" ? "Seats offered" : e.state.toLowerCase()}</Badge>
                {e.state === "OFFERED" && e.offeredBookingId && <OfferLink bookingId={e.offeredBookingId} />}
                {(e.state === "WAITING" || e.state === "OFFERED") && (
                  <button type="button" className="ghost" disabled={leave.busy} onClick={() => void leave.run(e)}>Leave</button>
                )}
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/** The offer is an ordinary held booking: the trip screen picks it up and shows the pay button. */
function OfferLink({ bookingId }: { bookingId: string }) {
  const { data } = useLoad(() => api<{ booking: Booking }>(`/bookings/${bookingId}`), [bookingId]);
  if (!data) return null;
  const b = data.booking;
  return <Link className="primary linkbtn" to={`/trips/${b.tripId}?from=${b.fromStopId}&to=${b.toStopId}&offer=${b.id}`}>Pay {rupees(b.amount)} · {dateTime(b.boardingAt)}</Link>;
}
