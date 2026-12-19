import { Router } from "express";
import { listNotificationsQuerySchema } from "@busflow/shared";
import { currentUser, requireAuth } from "../../middleware/auth";
import { pageOf } from "../../utils/http";
import { serializeNotification, type NotificationService } from "./notification.service";

export function notificationsRoutes(svc: NotificationService, jwtSecret: string): Router {
  const r = Router();
  r.use("/notifications", requireAuth(jwtSecret));
  r.get("/notifications", async (req, res) => {
    const q = listNotificationsQuerySchema.parse(req.query);
    const { items, total, unread } = await svc.list(currentUser(req), { page: q.page, limit: q.limit, unreadOnly: q.unreadOnly ?? false });
    res.json({ ...pageOf(items.map(serializeNotification), total, q.page, q.limit), unread });
  });
  r.post("/notifications/read-all", async (req, res) => {
    res.json({ updated: await svc.markAllRead(currentUser(req)) });
  });
  r.post("/notifications/:id/read", async (req, res) => {
    await svc.markRead(currentUser(req), String(req.params.id));
    res.status(204).end();
  });
  return r;
}
