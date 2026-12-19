import { describe, expect, it } from "vitest";
import { createLogger } from "@busflow/observability";
import { SearchCache } from "../src/modules/search/search.cache";

/** A minimal in-memory stand-in for the three Redis calls the cache makes. */
function fakeRedis() {
  const store = new Map<string, string>();
  return {
    store,
    get: async (k: string) => store.get(k) ?? null,
    set: async (k: string, v: string) => {
      store.set(k, v);
      return "OK";
    },
    pipeline: () => ({ incr: () => undefined, exec: async () => [] }),
  };
}
const log = createLogger({ service: "test", level: "silent" });
const params = { from: "a", to: "b", date: "2030-01-01", includeSoldOut: false };

describe("SearchCache single-flight", () => {
  it("50 concurrent misses on one key compute once, and all get the same answer", async () => {
    const cache = new SearchCache(fakeRedis() as never, log);
    let computes = 0;
    const compute = async () => {
      computes++;
      await new Promise((r) => setTimeout(r, 30));
      return { n: 7 };
    };
    const results = await Promise.all(Array.from({ length: 50 }, () => cache.getOrCompute(params, compute)));
    expect(computes).toBe(1);
    expect(results.every((r) => r.value.n === 7)).toBe(true);
  });

  it("different keys are computed separately", async () => {
    const cache = new SearchCache(fakeRedis() as never, log);
    let computes = 0;
    const compute = async () => {
      computes++;
      await new Promise((r) => setTimeout(r, 10));
      return 1;
    };
    await Promise.all([cache.getOrCompute(params, compute), cache.getOrCompute({ ...params, to: "c" }, compute)]);
    expect(computes).toBe(2);
  });

  it("a failed computation is not cached or remembered: waiters see the error, the next call retries", async () => {
    const cache = new SearchCache(fakeRedis() as never, log);
    let computes = 0;
    const flaky = async () => {
      computes++;
      await new Promise((r) => setTimeout(r, 20));
      if (computes === 1) throw new Error("boom");
      return "ok";
    };
    const first = await Promise.allSettled([cache.getOrCompute(params, flaky), cache.getOrCompute(params, flaky)]);
    expect(first.every((r) => r.status === "rejected")).toBe(true);
    expect(computes).toBe(1);
    expect((await cache.getOrCompute(params, flaky)).value).toBe("ok");
  });
});
