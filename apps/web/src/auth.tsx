import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { api, hasTokens, onTokensChange, setTokens, type Tokens, type User } from "./api";

interface AuthState {
  user: User | null;
  loading: boolean;
  login(email: string, password: string): Promise<User>;
  register(name: string, email: string, password: string): Promise<User>;
  logout(): Promise<void>;
}
const Ctx = createContext<AuthState | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(hasTokens());

  useEffect(() => {
    if (!hasTokens()) return;
    api<{ user: User }>("/auth/me")
      .then((r) => setUser(r.user))
      .catch(() => setTokens(null))
      .finally(() => setLoading(false));
  }, []);
  // Another tab logging out (or a failed refresh) clears the tokens: reflect it here.
  useEffect(() => onTokensChange(() => !hasTokens() && setUser(null)), []);

  const finish = useCallback((r: Tokens & { user: User }) => {
    setTokens({ accessToken: r.accessToken, refreshToken: r.refreshToken });
    setUser(r.user);
    return r.user;
  }, []);

  const value = useMemo<AuthState>(
    () => ({
      user,
      loading,
      login: async (email, password) => finish(await api("/auth/login", { body: { email, password }, anonymous: true })),
      register: async (name, email, password) => finish(await api("/auth/register", { body: { name, email, password }, anonymous: true })),
      logout: async () => {
        const rt = JSON.parse(localStorage.getItem("busflow.tokens") ?? "null")?.refreshToken as string | undefined;
        if (rt) await api("/auth/logout", { body: { refreshToken: rt }, anonymous: true }).catch(() => undefined);
        setTokens(null);
        setUser(null);
      },
    }),
    [user, loading, finish],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useAuth(): AuthState {
  const v = useContext(Ctx);
  if (!v) throw new Error("useAuth outside AuthProvider");
  return v;
}
