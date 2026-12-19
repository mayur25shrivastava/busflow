import { api, type Notice, type Page } from "../api";
import { dateTime } from "../format";
import { Empty, ErrorNote, useAction, useLoad } from "../components/ui";

export default function Notifications() {
  const { data, error, loading, reload } = useLoad(() => api<Page<Notice> & { unread: number }>("/notifications?limit=50"), [], 5_000);
  const markAll = useAction(async () => {
    await api("/notifications/read-all", { method: "POST" });
    reload();
  });
  const markOne = useAction(async (id: string) => {
    await api(`/notifications/${id}/read`, { method: "POST" });
    reload();
  });
  if (loading) return <p className="muted">Loading…</p>;
  const items = data?.items ?? [];
  return (
    <div>
      <div className="pagehead">
        <h1>Notifications</h1>
        {(data?.unread ?? 0) > 0 && <button type="button" className="ghost" disabled={markAll.busy} onClick={() => void markAll.run()}>Mark all read</button>}
      </div>
      <ErrorNote error={error ?? markAll.error ?? markOne.error} />
      {items.length === 0 && <Empty>Nothing yet.</Empty>}
      <ul className="stack">
        {items.map((n) => (
          <li key={n.id} className={`card notice ${n.readAt ? "read" : "unread"}`} data-testid="notice">
            <div>
              <strong>{n.title}</strong>
              <div>{n.body}</div>
              <div className="muted">{dateTime(n.createdAt)}</div>
            </div>
            {!n.readAt && <button type="button" className="ghost" onClick={() => void markOne.run(n.id)}>Mark read</button>}
          </li>
        ))}
      </ul>
    </div>
  );
}
