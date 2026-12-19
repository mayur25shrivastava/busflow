import type { SeatMap, SeatState } from "../api";

const LABEL: Record<SeatState, string> = { free: "available", held: "held by someone", booked: "booked" };

/**
 * The bus as a grid. State is shown by colour AND by a text/icon marker and an aria-label (never colour alone).
 * An aisle gap is drawn in the middle of the row.
 */
export function SeatGrid({ map, selected, onToggle, disabled }: { map: SeatMap; selected: Set<number>; onToggle(seatIndex: number): void; disabled?: boolean }) {
  const { rows, cols } = map.layout;
  const byPos = new Map(map.seats.map((s) => [`${s.row}:${s.col}`, s]));
  const aisleAfter = cols >= 3 ? Math.ceil(cols / 2) : -1;
  return (
    <div className="seatgrid" role="group" aria-label="Seat map" style={{ gridTemplateColumns: `repeat(${cols + (aisleAfter > 0 ? 1 : 0)}, minmax(0, 3rem))` }}>
      {Array.from({ length: rows }).flatMap((_, r) =>
        Array.from({ length: cols + (aisleAfter > 0 ? 1 : 0) }).map((__, c) => {
          if (aisleAfter > 0 && c === aisleAfter) return <span key={`a${r}`} className="aisle" aria-hidden />;
          const col = aisleAfter > 0 && c > aisleAfter ? c - 1 : c;
          const seat = byPos.get(`${r}:${col}`);
          if (!seat) return <span key={`${r}:${c}`} />;
          const isSel = selected.has(seat.seatIndex);
          const state = isSel ? "selected" : seat.state;
          return (
            <button
              key={seat.seatIndex}
              type="button"
              className={`seat ${state}`}
              disabled={disabled || seat.state !== "free"}
              aria-pressed={isSel}
              aria-label={`Seat ${seat.label}, ${isSel ? "selected" : LABEL[seat.state]}`}
              data-seat={seat.label}
              data-state={state}
              onClick={() => onToggle(seat.seatIndex)}
            >
              {seat.label}
              {seat.state === "booked" && <span aria-hidden> ×</span>}
              {seat.state === "held" && <span aria-hidden> …</span>}
            </button>
          );
        }),
      )}
    </div>
  );
}

export function SeatLegend() {
  return (
    <ul className="legend" aria-label="Legend">
      <li><span className="seat free" /> Available</li>
      <li><span className="seat selected" /> Your choice</li>
      <li><span className="seat held" /> Held … </li>
      <li><span className="seat booked" /> Booked ×</li>
    </ul>
  );
}
