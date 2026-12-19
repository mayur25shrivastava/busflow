import { Router } from "express";
import { joinWaitlistSchema } from "@busflow/shared";
import { currentUser, requireAuth } from "../../middleware/auth";
import { serializeEntry, type WaitlistService } from "./waitlist.service";

export function waitlistRoutes(waitlist: WaitlistService, jwtSecret: string): Router {
  const r = Router();
  r.use("/waitlist", requireAuth(jwtSecret));
  r.post("/waitlist", async (req, res) => {
    const entry = await waitlist.join(currentUser(req), joinWaitlistSchema.parse(req.body));
    res.status(201).json({ entry: serializeEntry(entry) });
  });
  r.get("/waitlist", async (req, res) => {
    res.json({ items: await waitlist.list(currentUser(req)) });
  });
  r.delete("/waitlist/:id", async (req, res) => {
    res.json({ entry: serializeEntry(await waitlist.leave(currentUser(req), String(req.params.id))) });
  });
  return r;
}
