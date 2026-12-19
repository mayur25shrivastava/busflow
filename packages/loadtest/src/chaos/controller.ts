import type { Api } from "../engine/client";
import type { Metrics } from "../engine/metrics";
import type { ChaosConfig } from "../gateway/server";
import { CALM } from "../gateway/server";
import { sleep } from "../rng";
import type { RedisControl, Stack } from "./stack";

/**
 * CHAOS CONTROLS. Each action breaks something the way production does, while traffic is flowing:
 *
 *   kill-worker / kill-all-workers   SIGKILL, then restart after `downS`. Jobs a dead worker had claimed come back after the visibility timeout.
 *   kill-api                         SIGKILL the API: in-flight requests die mid-flight, clients see connection errors, retries follow.
 *   redis-restart persist|wipe       Redis down for `downS`, then back with its data (persist) or empty (wipe): holds, queue, rate-limit state gone.
 *   webhooks <patch>                 turn the mock gateway's misbehaviour up or down (duplicates, delays, drops, out-of-order, forgeries, refund failures)
 *
 * The goal is never "nothing fails" (requests during an outage must fail); it is "when the dust settles
 * the invariants hold". The checker, not the chaos controller, decides pass/fail.
 */
export type ChaosAction =
  | { type: "webhooks"; patch: Partial<ChaosConfig>; label?: string }
  | { type: "kill-worker"; index?: number; downS: number }
  | { type: "kill-all-workers"; downS: number }
  | { type: "kill-api"; downS: number }
  | { type: "redis-restart"; mode: "persist" | "wipe"; downS: number };

export interface ChaosStep {
  atS: number;
  action: ChaosAction;
}

/** The "everything is a bit broken" gateway settings used by the webhook and full presets. */
export const WEBHOOK_STORM: Partial<ChaosConfig> = {
  delayMinMs: 0, delayMaxMs: 1500,
  slowProb: 0.05, slowDelayMs: 40_000, // slower than PAYMENT_WINDOW_SECONDS (30): lands after the hold expired
  dupProb: 0.3, maxExtraCopies: 3,
  dropProb: 0.1,
  flakyProb: 0.1, doublePayProb: 0.03, forgeProb: 0.05,
  refundFailProb: 0.1, refundAmbiguousProb: 0.05, orderFailProb: 0.02,
};

export type Preset = "none" | "webhooks" | "full";

/** Build a plan scaled to the length of the load phase so short and long runs exercise the same sequence. */
export function presetPlan(preset: Preset, loadSeconds: number): ChaosStep[] {
  if (preset === "none") return [];
  const at = (f: number) => Math.round(loadSeconds * f);
  const steps: ChaosStep[] = [{ atS: 0, action: { type: "webhooks", patch: WEBHOOK_STORM, label: "webhook storm on" } }];
  if (preset === "full") {
    steps.push(
      { atS: at(0.2), action: { type: "kill-worker", index: 0, downS: 4 } },
      { atS: at(0.35), action: { type: "redis-restart", mode: "persist", downS: 3 } },
      { atS: at(0.5), action: { type: "kill-all-workers", downS: 6 } },
      { atS: at(0.62), action: { type: "kill-api", downS: 3 } },
      { atS: at(0.75), action: { type: "redis-restart", mode: "wipe", downS: 3 } },
    );
  }
  return steps;
}

export class ChaosController {
  private timers: NodeJS.Timeout[] = [];
  private pendingRecoveries: Promise<void>[] = [];

  constructor(
    private readonly stack: Stack,
    private readonly redis: RedisControl,
    private readonly gateway: Api,
    private readonly metrics: Metrics,
  ) {}

  /** Schedule every step relative to now. */
  start(plan: ChaosStep[]): void {
    for (const step of plan) {
      const t = setTimeout(() => this.pendingRecoveries.push(this.apply(step.action).catch((e: Error) => this.metrics.event("chaos-error", e.message))), step.atS * 1000);
      this.timers.push(t);
    }
  }

  cancelPending(): void {
    for (const t of this.timers) clearTimeout(t);
    this.timers = [];
  }

  /** Stop the chaos, wait for every outage to finish, and make sure everything is running and calm. */
  async settle(): Promise<void> {
    this.cancelPending();
    await Promise.allSettled(this.pendingRecoveries);
    await this.webhooks(CALM, "gateway calm again");
    if (!this.stack.api.running) await this.stack.api.start();
    for (const w of this.stack.workers) if (!w.running) await w.start(false);
  }

  async apply(a: ChaosAction): Promise<void> {
    const m = this.metrics;
    switch (a.type) {
      case "webhooks":
        return this.webhooks(a.patch, a.label ?? "gateway chaos changed");
      case "kill-worker": {
        const w = this.stack.workers[a.index ?? Math.floor(Math.random() * this.stack.workers.length)];
        if (!w) return;
        m.event("chaos", `SIGKILL ${w.spec.name} (back in ${a.downS}s)`);
        m.inc("chaos_worker_kills");
        await w.kill();
        await sleep(a.downS * 1000);
        await w.start(false);
        m.event("chaos", `${w.spec.name} restarted`);
        return;
      }
      case "kill-all-workers": {
        m.event("chaos", `SIGKILL all ${this.stack.workers.length} workers (back in ${a.downS}s)`);
        m.inc("chaos_worker_kills", this.stack.workers.length);
        await Promise.all(this.stack.workers.map((w) => w.kill()));
        await sleep(a.downS * 1000);
        for (const w of this.stack.workers) await w.start(false);
        m.event("chaos", "all workers restarted");
        return;
      }
      case "kill-api": {
        m.event("chaos", `SIGKILL api (back in ${a.downS}s)`);
        m.inc("chaos_api_kills");
        await this.stack.api.kill();
        await sleep(a.downS * 1000);
        await this.stack.api.start();
        m.event("chaos", "api restarted and ready");
        return;
      }
      case "redis-restart": {
        m.event("chaos", `redis restart (${a.mode}, down ${a.downS}s)`);
        m.inc(a.mode === "wipe" ? "chaos_redis_wipes" : "chaos_redis_restarts");
        await this.redis.restart(a.mode, a.downS * 1000);
        m.event("chaos", `redis back (${a.mode === "wipe" ? "EMPTY" : "data restored"})`);
        return;
      }
    }
  }

  private async webhooks(patch: Partial<ChaosConfig>, label: string): Promise<void> {
    this.metrics.event("chaos", label);
    await this.gateway.call({ op: "chaos", path: "/chaos", method: "POST", body: patch, measure: false });
  }
}
