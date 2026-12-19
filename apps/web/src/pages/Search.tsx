import { useState, type FormEvent } from "react";
import { Link } from "react-router-dom";
import { api, type SearchItem } from "../api";
import { dateTime, duration, istDate, rupees, timeOnly } from "../format";
import { useStops } from "../stops";
import { Empty, ErrorNote, useAction } from "../components/ui";

export default function Search() {
  const { stops, error: stopsError } = useStops();
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [date, setDate] = useState(istDate(0));
  const [results, setResults] = useState<SearchItem[] | null>(null);
  const [searched, setSearched] = useState<{ from: string; to: string } | null>(null);

  const search = useAction(async () => {
    const r = await api<{ items: SearchItem[] }>(`/search/trips?from=${from}&to=${to}&date=${date}&includeSoldOut=true`, { anonymous: true });
    setResults(r.items);
    setSearched({ from, to });
  });
  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    void search.run();
  };

  return (
    <div>
      <h1>Where to?</h1>
      <form className="card searchform" onSubmit={onSubmit}>
        <label>From
          <select aria-label="From" value={from} onChange={(e) => setFrom(e.target.value)} required>
            <option value="">Choose a stop</option>
            {stops.map((s) => <option key={s.id} value={s.id}>{s.name}, {s.city}</option>)}
          </select>
        </label>
        <label>To
          <select aria-label="To" value={to} onChange={(e) => setTo(e.target.value)} required>
            <option value="">Choose a stop</option>
            {stops.filter((s) => s.id !== from).map((s) => <option key={s.id} value={s.id}>{s.name}, {s.city}</option>)}
          </select>
        </label>
        <label>Date<input type="date" value={date} min={istDate(0)} onChange={(e) => setDate(e.target.value)} required /></label>
        <button className="primary" disabled={!from || !to || search.busy}>{search.busy ? "Searching…" : "Search buses"}</button>
      </form>
      {stopsError && <p className="note error">Could not load stops. Is the API running?</p>}
      <ErrorNote error={search.error} />

      {results && results.length === 0 && <Empty>No buses on that date for this journey. Try another day.</Empty>}
      <ul className="results" aria-label="Search results">
        {results?.map((t) => (
          <li key={t.tripId} className="card result" data-testid="result">
            <div>
              <strong>{t.operator.companyName}</strong>
              <div className="muted">{t.bus.name ?? t.bus.regNo} · {t.routeName}</div>
            </div>
            <div className="times">
              <span>{timeOnly(t.boardingAt)}</span> → <span>{timeOnly(t.arrivalAt)}</span>
              <div className="muted">{duration(t.durationMinutes)} · {dateTime(t.boardingAt)}</div>
            </div>
            <div className="buy">
              <div className="price">{rupees(t.price)}</div>
              <div className={t.seatsAvailable === 0 ? "muted" : ""}>{t.seatsAvailable === 0 ? "Sold out" : `${t.seatsAvailable} seats left`}</div>
              <Link className="primary linkbtn" to={`/trips/${t.tripId}?from=${searched?.from}&to=${searched?.to}`}>{t.seatsAvailable === 0 ? "View / waitlist" : "Select seats"}</Link>
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}
