import { useEffect, useRef, useState } from "react";
import { api, ApiError, type RoomStatus } from "../api";

/**
 * Shown when the server answers a hold with WAITING_ROOM_REQUIRED. Joins the line, then polls every few seconds
 * (polling doubles as the heartbeat that keeps the place in line; the server drops people who stop polling).
 * Calls `onAdmitted` once, when the server admits the user.
 */
export function WaitingRoomPanel({ tripId, onAdmitted, onLeave }: { tripId: string; onAdmitted(): void; onLeave(): void }) {
  const [status, setStatus] = useState<RoomStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const admitted = useRef(false);

  useEffect(() => {
    let alive = true;
    const step = async (first: boolean) => {
      try {
        const s = await api<RoomStatus>(`/waiting-room/${tripId}`, { method: first ? "POST" : "GET" });
        if (!alive) return;
        setError(null);
        setStatus(s);
        if ((s.state === "ADMITTED" || s.state === "NOT_REQUIRED") && !admitted.current) {
          admitted.current = true;
          onAdmitted();
        }
        // Dropped for inactivity (a sleeping laptop): rejoin at the back.
        if (s.state === "NOT_IN_ROOM") await step(true);
      } catch (e) {
        if (alive) setError(e instanceof ApiError ? e.message : "Connection problem; retrying…");
      }
    };
    void step(true);
    const t = setInterval(() => void step(false), 3000);
    return () => {
      alive = false;
      clearInterval(t);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tripId]);

  const leave = async () => {
    await api(`/waiting-room/${tripId}`, { method: "DELETE" }).catch(() => undefined);
    onLeave();
  };

  return (
    <section className="card waiting" aria-live="polite" data-testid="waiting-room">
      <h3>This trip is in high demand</h3>
      {status?.state === "WAITING" ? (
        <>
          <p className="big" data-testid="queue-position">You are #{status.position} in line</p>
          <p className="muted">{status.queueLength} waiting. Keep this page open: you will be let in automatically, in the order you arrived.</p>
        </>
      ) : status?.state === "ADMITTED" ? (
        <p className="big">You are in. Placing your hold…</p>
      ) : (
        <p className="muted">Joining the line…</p>
      )}
      {error && <p className="note error">{error}</p>}
      <button type="button" className="ghost" onClick={leave}>Leave the line</button>
    </section>
  );
}
