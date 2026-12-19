import { useEffect, useState, type ReactNode } from "react";
import { Link, NavLink, Navigate, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { api, type Notice, type Page } from "./api";
import { useAuth } from "./auth";
import BookingsPage from "./pages/Bookings";
import { LoginPage, RegisterPage } from "./pages/Login";
import NotificationsPage from "./pages/Notifications";
import { OperatorPage } from "./pages/Operator";
import SearchPage from "./pages/Search";
import TripPage from "./pages/Trip";
import WaitlistPage from "./pages/Waitlist";

function RequireAuth({ children, role }: { children: ReactNode; role?: "operator" }) {
  const { user, loading } = useAuth();
  const loc = useLocation();
  if (loading) return <p className="muted">Loading…</p>;
  if (!user) return <Navigate to="/login" state={{ from: loc.pathname + loc.search }} replace />;
  if (role === "operator" && user.role === "passenger") return <p className="error" role="alert">This page is for operators.</p>;
  return <>{children}</>;
}

/** Unread count, refreshed by polling (push for notifications is a later improvement). */
function useUnread(enabled: boolean): number {
  const [n, setN] = useState(0);
  useEffect(() => {
    if (!enabled) return setN(0);
    let live = true;
    const tick = () => api<Page<Notice> & { unread?: number }>("/notifications?limit=1&unreadOnly=true").then((r) => live && setN(r.unread ?? r.total)).catch(() => undefined);
    void tick();
    const t = setInterval(tick, 10_000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [enabled]);
  return n;
}

export function App() {
  const { user, logout } = useAuth();
  const nav = useNavigate();
  const unread = useUnread(!!user);
  return (
    <>
      <a className="skip" href="#main">Skip to content</a>
      <header className="top">
        <Link to="/" className="brand">BusFlow</Link>
        <nav aria-label="Main">
          <NavLink to="/">Search</NavLink>
          {user && <NavLink to="/bookings">My tickets</NavLink>}
          {user && <NavLink to="/waitlist">Waitlist</NavLink>}
          {user && (
            <NavLink to="/notifications">
              Alerts{unread > 0 && <span className="badge" aria-label={`${unread} unread`}>{unread}</span>}
            </NavLink>
          )}
          {user && user.role !== "passenger" && <NavLink to="/operator">Operator</NavLink>}
        </nav>
        <div className="who">
          {user ? (
            <>
              <span className="muted">{user.name}</span>
              <button className="link" onClick={() => void logout().then(() => nav("/"))}>Sign out</button>
            </>
          ) : (
            <Link to="/login">Sign in</Link>
          )}
        </div>
      </header>
      <main id="main">
        <Routes>
          <Route path="/" element={<SearchPage />} />
          <Route path="/login" element={<LoginPage />} />
          <Route path="/register" element={<RegisterPage />} />
          <Route path="/trips/:tripId" element={<TripPage />} />
          <Route path="/bookings" element={<RequireAuth><BookingsPage /></RequireAuth>} />
          <Route path="/waitlist" element={<RequireAuth><WaitlistPage /></RequireAuth>} />
          <Route path="/notifications" element={<RequireAuth><NotificationsPage /></RequireAuth>} />
          <Route path="/operator" element={<RequireAuth role="operator"><OperatorPage /></RequireAuth>} />
          <Route path="*" element={<p>Page not found. <Link to="/">Back to search</Link></p>} />
        </Routes>
      </main>
    </>
  );
}
