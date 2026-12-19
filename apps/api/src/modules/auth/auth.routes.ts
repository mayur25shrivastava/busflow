import { Router } from "express";
import { createOperatorSchema, loginSchema, refreshSchema, registerSchema } from "@busflow/shared";
import { currentUser, requireAuth, requireRole } from "../../middleware/auth";
import { toPublicUser, type AuthService } from "./auth.service";

export function authRoutes(auth: AuthService, jwtSecret: string): Router {
  const r = Router();
  const authenticated = requireAuth(jwtSecret);

  r.post("/auth/register", async (req, res) => {
    const input = registerSchema.parse(req.body);
    res.status(201).json(await auth.register(input));
  });

  r.post("/auth/login", async (req, res) => {
    const { email, password } = loginSchema.parse(req.body);
    res.json(await auth.login(email, password));
  });

  r.post("/auth/refresh", async (req, res) => {
    const { refreshToken } = refreshSchema.parse(req.body);
    res.json(await auth.refresh(refreshToken));
  });

  r.post("/auth/logout", async (req, res) => {
    const { refreshToken } = refreshSchema.parse(req.body);
    await auth.logout(refreshToken);
    res.status(204).end();
  });

  r.get("/auth/me", authenticated, async (req, res) => {
    res.json({ user: await auth.me(currentUser(req).id) });
  });

  // Operators are never self-service: an admin vets and creates them.
  r.post("/admin/operators", authenticated, requireRole("admin"), async (req, res) => {
    const { companyName, ...rest } = createOperatorSchema.parse(req.body);
    const user = await auth.createUser({ ...rest, role: "operator", companyName });
    res.status(201).json({ user: toPublicUser(user) });
  });

  return r;
}
