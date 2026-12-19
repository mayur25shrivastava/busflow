import { useState, type FormEvent } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { useAuth } from "../auth";
import { ErrorNote, Field } from "../components/ui";

function useAfterLogin() {
  const nav = useNavigate();
  const loc = useLocation();
  return (role: string) => nav((loc.state as { from?: string } | null)?.from ?? (role === "passenger" ? "/" : "/operator"), { replace: true });
}

export function LoginPage() {
  const { login } = useAuth();
  const done = useAfterLogin();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      done((await login(email, password)).role);
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="card narrow" onSubmit={(e) => void submit(e)}>
      <h1>Sign in</h1>
      <Field label="Email"><input type="email" required autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} /></Field>
      <Field label="Password"><input type="password" required autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} /></Field>
      <ErrorNote error={error} />
      <button className="primary" disabled={busy}>{busy ? "Signing in…" : "Sign in"}</button>
      <p className="muted">New here? <Link to="/register">Create an account</Link></p>
    </form>
  );
}

export function RegisterPage() {
  const { register } = useAuth();
  const done = useAfterLogin();
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      done((await register(name, email, password)).role);
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="card narrow" onSubmit={(e) => void submit(e)}>
      <h1>Create account</h1>
      <Field label="Name"><input required autoComplete="name" value={name} onChange={(e) => setName(e.target.value)} /></Field>
      <Field label="Email"><input type="email" required autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} /></Field>
      <Field label="Password (8+ characters)"><input type="password" required minLength={8} autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} /></Field>
      <ErrorNote error={error} />
      <button className="primary" disabled={busy}>{busy ? "Creating…" : "Create account"}</button>
      <p className="muted">Already registered? <Link to="/login">Sign in</Link></p>
    </form>
  );
}
