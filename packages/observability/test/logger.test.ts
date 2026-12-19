import { describe, expect, it } from "vitest";
import { Writable } from "node:stream";
import { createLogger, resolveCorrelationId, runWithContext } from "../src";

function capture() {
  const lines: Record<string, unknown>[] = [];
  const destination = new Writable({
    write(chunk, _enc, cb) {
      lines.push(JSON.parse(chunk.toString()));
      cb();
    },
  });
  return { lines, destination };
}

describe("logger", () => {
  it("stamps the correlation id from the async context on every line", async () => {
    const { lines, destination } = capture();
    const log = createLogger({ service: "test", level: "info", destination });

    await runWithContext({ correlationId: "req-12345678" }, async () => {
      log.info("first");
      await new Promise((r) => setTimeout(r, 5)); // context must survive async boundaries
      log.info("second");
    });
    log.info("outside");

    expect(lines[0]).toMatchObject({ msg: "first", correlationId: "req-12345678", service: "test" });
    expect(lines[1]).toMatchObject({ msg: "second", correlationId: "req-12345678" });
    expect(lines[2]).not.toHaveProperty("correlationId");
  });

  it("keeps concurrent requests' ids separate", async () => {
    const { lines, destination } = capture();
    const log = createLogger({ service: "test", level: "info", destination });
    await Promise.all(
      ["aaaaaaaa", "bbbbbbbb"].map((id) =>
        runWithContext({ correlationId: id }, async () => {
          await new Promise((r) => setTimeout(r, id === "aaaaaaaa" ? 10 : 1));
          log.info({ id }, "work");
        }),
      ),
    );
    for (const line of lines) expect(line.correlationId).toBe(line.id);
  });

  it("redacts secrets", () => {
    const { lines, destination } = capture();
    const log = createLogger({ service: "test", level: "info", destination });
    log.info({ password: "hunter2", user: { password: "hunter3" } }, "login");
    expect(JSON.stringify(lines[0])).not.toContain("hunter");
  });
});

describe("resolveCorrelationId", () => {
  it("accepts a sane incoming id", () => {
    expect(resolveCorrelationId("abc-12345678")).toBe("abc-12345678");
  });
  it("replaces missing or unsafe ids", () => {
    expect(resolveCorrelationId(undefined)).toMatch(/^[0-9a-f-]{36}$/);
    expect(resolveCorrelationId("bad id\nwith newline")).toMatch(/^[0-9a-f-]{36}$/);
    expect(resolveCorrelationId("x")).toMatch(/^[0-9a-f-]{36}$/);
  });
});
