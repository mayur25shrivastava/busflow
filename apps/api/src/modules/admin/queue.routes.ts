import { Router } from "express";
import type { Queue } from "@busflow/queue";
import { currentUser, requireAuth, requireRole } from "../../middleware/auth";
import { notFound } from "../../errors";

/** Admin-only visibility into the job queue and its dead-letter queue. */
export function adminQueueRoutes(queue: Queue, jwtSecret: string): Router {
  const r = Router();
  r.use("/admin/queue", requireAuth(jwtSecret), requireRole("admin"));
  r.get("/admin/queue", async (_req, res) => {
    res.json({ queue: queue.name, stats: await queue.stats(), dead: await queue.deadJobs(50) });
  });
  r.post("/admin/queue/dead/:id/retry", async (req, res) => {
    void currentUser(req);
    if (!(await queue.retryDead(String(req.params.id)))) throw notFound("Dead job");
    res.status(202).json({ retried: true });
  });
  return r;
}
