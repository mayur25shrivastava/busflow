import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { api, ApiError, type Booking } from "../api";
import { useAuth } from "../auth";
import { clock, dateTime, newKey, rupees } from "../format";
import { useLiveSeatMap, useNow } from "../hooks";
import { useStops } from "../stops";
import { SeatGrid, SeatLegend } from "../components/SeatGrid";
import { WaitingRoomPanel } from "../components/WaitingRoomPanel";
import { Badge, ErrorNote, useAction } from "../components/ui";

type Phase = { name: "choose" } | { name: "queue" } | { name: "held"; booking: Booking } | { name: "paying"; booking: Booking } | { name: "done"; booking: Booking };

/**
 * The booking screen: live seat map -> hold -> pay -> ticket.
 * Idempotency: one key per hold ATTEMPT, kept in a ref, so a retry after a network error or after leaving the
 * waiting room re-sends the same key and can never create a second hold. It is replaced only when the passenger
 * changes their seat selection.
 */
export default function Trip() {
  const { tripId = "" } = useParams();
  const [q] = useSearchParams();
  const from = q.get("from") ?? "";
  const to = q.get("to") ?? "";
  const { user } = useAuth();
  const nav = useNavigate();
  const { byId } = useStops();
  const { seatMap, error, status, reload } = useLiveSeatMap(tripId, from, to);
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [phase, setPhase] = useState<Phase>({ name: "choose" });
  const key = useRef(newKey());
  const now = useNow(250);
  const offerId = q.get("offer");

  // Arriving from "My bookings" (Continue) or from a waitlist offer: resume the existing held booking, which lives on
  // the server, instead of starting a new selection.
  useEffect(() => {
    if (!offerId || !user) return;
    api<{ booking: Booking }>(`/bookings/${offerId}`)
      .then((r) => {
        if (r.booking.state === "HELD" && new Date(r.booking.holdExpiresAt).getTime() > Date.now()) setPhase({ name: "held", booking: r.booking });
      })
      .catch(() => undefined);
  }, [offerId, user]);

  const toggle = (i: number) => {
    key.current = newKey(); // different request -> different idempotency key
    setSelected((s) => {
      const n = new Set(s);
      if (n.has(i)) n.delete(i);
      else if (n.size < 6) n.add(i);
      return n;
    });
  };

  // Seats someone else took while we were choosing drop out of the selection.
  useEffect(() => {
    if (!seatMap || phase.name !== "choose") return;
    const free = new Set(seatMap.seats.filter((s) => s.state === "free").map((s) => s.seatIndex));
    setSelected((s) => (s.size && [...s].some((i) => !free.has(i)) ? new Set([...s].filter((i) => free.has(i))) : s));
  }, [seatMap, phase.name]);

  const hold = useAction(async () => {
    if (!user) {
      nav("/login", { state: { from: `/trips/${tripId}?from=${from}&to=${to}` } });
      return;
    }
    try {
      const r = await api<{ booking: Booking }>("/bookings/hold", {
        body: { tripId, from, to, seatIndexes: [...selected].sort((a, b) => a - b) },
        headers: { "Idempotency-Key": key.current },
      });
      setPhase({ name: "held", booking: r.booking });
    } catch (e) {
      if (e instanceof ApiError && e.code === "WAITING_ROOM_REQUIRED") {
        setPhase({ name: "queue" });
        return;
      }
      if (e instanceof ApiError && e.code === "SEATS_UNAVAILABLE") {
        key.current = newKey();
        setSelected(new Set());
        reload();
      }
      throw e;
    }
  });

  const pay = useAction(async (booking: Booking) => {
    setPhase({ name: "paying", booking });
    try {
      const p = await api<{ payment: { orderId: string; amount: number } }>(`/bookings/${booking.id}/pay`, { method: "POST" });
      // The demo gateway stands in for the provider's checkout page; in production the customer pays there and the
      // provider calls our webhook.
      await api("/dev/mock-gateway/pay", { body: { orderId: p.payment.orderId, amount: p.payment.amount }, anonymous: true });
      for (let i = 0; i < 40; i++) {
        const b = (await api<{ booking: Booking }>(`/bookings/${booking.id}`)).booking;
        if (b.state === "CONFIRMED") return setPhase({ name: "done", booking: b });
        if (b.state === "EXPIRED" || b.state === "CANCELLED") throw new ApiError(409, "HOLD_LOST", "Your hold expired before the payment completed.");
        await new Promise((r) => setTimeout(r, 500));
      }
      throw new ApiError(504, "TIMEOUT", "Payment is taking longer than usual. Check My bookings shortly.");
    } catch (e) {
      setPhase({ name: "held", booking });
      throw e;
    }
  });

  const release = useAction(async (booking: Booking) => {
    await api(`/bookings/${booking.id}/cancel`, { method: "POST" });
    key.current = newKey();
    setSelected(new Set());
    setPhase({ name: "choose" });
    reload();
  });

  // Hold lapsed while we were looking at the timer.
  useEffect(() => {
    if (phase.name === "held" && new Date(phase.booking.holdExpiresAt).getTime() <= now) {
      setPhase({ name: "choose" });
      setSelected(new Set());
      key.current = newKey();
      reload();
    }
  }, [now, phase, reload]);

  const price = seatMap?.price ?? 0;
  const total = price * selected.size;
  const labels = useMemo(() => (seatMap ? seatMap.seats.filter((s) => selected.has(s.seatIndex)).map((s) => s.label) : []), [seatMap, selected]);
  const soldOut = seatMap ? seatMap.summary.free === 0 : false;

  if (error && !seatMap) return <ErrorNote error={error} />;
  if (!seatMap) return <p className="muted">Loading seats…</p>;

  const fromName = byId.get(from)?.name ?? "";
  const toName = byId.get(to)?.name ?? "";
  const holdLeft = phase.name === "held" || phase.name === "paying" ? new Date(phase.booking.holdExpiresAt).getTime() - now : 0;

  return (
    <div className="trip">
      <header className="pagehead">
        <div>
          <h1>{fromName} → {toName}</h1>
          <p className="muted">Departs {dateTime(seatMap.boardingAt)} · arrives {dateTime(seatMap.arrivalAt)} · {rupees(price)} per seat</p>
        </div>
        <span className={`live ${status}`} data-testid="live-status" title="Seat availability updates live">
          <span className="dot" aria-hidden /> {status === "live" ? "Live" : status === "connecting" ? "Connecting…" : "Reconnecting…"}
        </span>
      </header>

      <div className="split">
        <section className="card">
          <div className="summary" data-testid="seat-summary">
            <Badge tone="ok">{seatMap.summary.free} free</Badge> <Badge tone="warn">{seatMap.summary.held} held</Badge> <Badge tone="muted">{seatMap.summary.booked} booked</Badge>
          </div>
          <SeatGrid map={seatMap} selected={selected} onToggle={toggle} disabled={phase.name !== "choose"} />
          <SeatLegend />
        </section>

        <aside className="side">
          {phase.name === "queue" && (
            <WaitingRoomPanel
              tripId={tripId}
              onAdmitted={() => void hold.run()}
              onLeave={() => setPhase({ name: "choose" })}
            />
          )}

          {phase.name === "choose" && (
            <section className="card">
              <h3>Your seats</h3>
              {selected.size === 0 ? (
                <p className="muted">{soldOut ? "This bus is sold out for your journey." : "Pick up to 6 seats."}</p>
              ) : (
                <p data-testid="selection">{labels.join(", ")} · <strong>{rupees(total)}</strong></p>
              )}
              <ErrorNote error={hold.error} />
              <button type="button" className="primary" disabled={selected.size === 0 || hold.busy} onClick={() => void hold.run()}>
                {hold.busy ? "Holding…" : user ? `Hold ${selected.size || ""} seat${selected.size === 1 ? "" : "s"}` : "Sign in to book"}
              </button>
              {soldOut && user && <Waitlist tripId={tripId} from={from} to={to} />}
            </section>
          )}

          {(phase.name === "held" || phase.name === "paying") && (
            <section className="card" data-testid="hold-panel">
              <h3>Seats held</h3>
              <p className="timer" data-testid="hold-timer" aria-live="off">{clock(holdLeft)}</p>
              <p className="muted">We are holding {phase.booking.seatIndexes.length} seat{phase.booking.seatIndexes.length === 1 ? "" : "s"} for you. Total <strong>{rupees(phase.booking.amount)}</strong>.</p>
              <ErrorNote error={pay.error ?? release.error} />
              <button type="button" className="primary" disabled={pay.busy || phase.name === "paying"} onClick={() => void pay.run(phase.booking)}>
                {phase.name === "paying" ? "Processing payment…" : `Pay ${rupees(phase.booking.amount)}`}
              </button>
              <button type="button" className="ghost" disabled={release.busy || phase.name === "paying"} onClick={() => void release.run(phase.booking)}>Release seats</button>
              <p className="fine">Demo mode: payment goes through a simulated gateway.</p>
            </section>
          )}

          {phase.name === "done" && (
            <section className="card ticket" data-testid="ticket">
              <h3>Booking confirmed</h3>
              <p>Seats {seatMap.seats.filter((s) => phase.booking.seatIndexes.includes(s.seatIndex)).map((s) => s.label).join(", ")}</p>
              <p className="muted">{fromName} → {toName} · {dateTime(phase.booking.boardingAt)}</p>
              <Link className="primary linkbtn" to="/bookings">My bookings</Link>
            </section>
          )}
        </aside>
      </div>
    </div>
  );
}

/** Sold out: offer the waitlist for the party size the passenger needs. */
function Waitlist({ tripId, from, to }: { tripId: string; from: string; to: string }) {
  const [count, setCount] = useState(1);
  const [joined, setJoined] = useState(false);
  const join = useAction(async () => {
    await api("/waitlist", { body: { tripId, from, to, seatCount: count } });
    setJoined(true);
  });
  if (joined) return <p className="note ok" data-testid="waitlist-joined">You are on the waitlist. We will notify you if seats free up. <Link to="/waitlist">View waitlist</Link></p>;
  return (
    <div className="waitlist">
      <hr />
      <p className="muted">Want these seats if someone cancels?</p>
      <label>Seats needed
        <select value={count} onChange={(e) => setCount(Number(e.target.value))}>
          {[1, 2, 3, 4, 5, 6].map((n) => <option key={n}>{n}</option>)}
        </select>
      </label>
      <ErrorNote error={join.error} />
      <button type="button" disabled={join.busy} onClick={() => void join.run()}>Join waitlist</button>
    </div>
  );
}
