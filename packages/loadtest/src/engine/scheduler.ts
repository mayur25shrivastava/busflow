import { runSession, Zipf, type Env } from "./journeys";
import { seededRng, sleep } from "../rng";

/**
 * OPEN-MODEL LOAD. Sessions ARRIVE on a schedule (Poisson process at a configured rate), whether
 * or not earlier sessions have finished, like real users on the internet. The alternative, a
 * closed model ("N virtual users loop forever, each waits for its response"), slows its own
 * arrival rate down exactly when the system slows down, which flatters the system: that is
 * coordinated omission (ADR 0018). We therefore (1) never wait for a session before starting the
 * next, (2) compute each arrival's INTENDED time up front and measure the first request from it,
 * and (3) report how late the generator itself ran, so you can tell when the generator, not the
 * system under test, was the bottleneck.
 */
export interface Stage {
  /** Seconds this stage lasts. */
  durationS: number;
  /** New sessions per second at the start and at the end of the stage (linear ramp between). */
  fromRate: number;
  toRate: number;
}

export interface LoadPlan {
  stages: Stage[];
  /** Stop starting sessions after this many (default: one per user, so "10k users" means 10k distinct passengers). */
  maxSessions: number;
  /** Safety valve: if this many sessions are in flight, new arrivals are DROPPED and counted (the generator is saturated). */
  maxInflight: number;
}

export function totalSessionsOf(stages: Stage[]): number {
  return Math.round(stages.reduce((n, s) => n + ((s.fromRate + s.toRate) / 2) * s.durationS, 0));
}

export async function runLoad(env: Env, plan: LoadPlan, signal?: AbortSignal): Promise<{ started: number; dropped: number }> {
  const rng = seededRng(env.seed);
  const zipf = new Zipf(env.world.trips.length, env.mix.skew);
  const t0 = Date.now();
  let intendedMs = 0; // offset of the next arrival from t0
  let started = 0;
  let dropped = 0;
  const running = new Set<Promise<void>>();

  // Event-loop lag probe: if a 10ms timer fires 200ms late, the generator process is overloaded.
  let probe = performance.now();
  const lag = setInterval(() => {
    const now = performance.now();
    env.metrics.recordLag(Math.max(0, now - probe - 10));
    probe = now;
  }, 10);
  lag.unref();

  try {
    let stageStart = 0;
    for (const stage of plan.stages) {
      const stageEnd = stageStart + stage.durationS * 1000;
      while (intendedMs < stageEnd && started + dropped < plan.maxSessions) {
        if (signal?.aborted) return { started, dropped };
        const progress = (intendedMs - stageStart) / (stageEnd - stageStart);
        const rate = Math.max(0.001, stage.fromRate + (stage.toRate - stage.fromRate) * progress);
        intendedMs += (-Math.log(1 - rng()) / rate) * 1000; // exponential gap: a Poisson arrival process
        if (intendedMs >= stageEnd) break;
        const wait = t0 + intendedMs - Date.now();
        if (wait > 0) await sleep(wait);

        if (running.size >= plan.maxInflight) {
          dropped++;
          env.metrics.inc("sessions_dropped_by_generator");
          continue;
        }
        const sessionNo = started++;
        const p = runSession(env, sessionNo, sessionNo, zipf, t0 + intendedMs).finally(() => running.delete(p));
        running.add(p);
      }
      stageStart = stageEnd;
    }
    await Promise.all(running); // let in-flight sessions finish (the run is open-loop for ARRIVALS, not abandoned mid-purchase)
  } finally {
    clearInterval(lag);
  }
  return { started, dropped };
}
