import { expect, test } from "bun:test";
import { ClientManager, traceAccess, withAccessTracer, type AccessResult, type AccessTracer } from "../src/index.js";

test("a shared client joins one initialization across independent caller spans", async () => {
  const manager = new ClientManager();
  const starts: unknown[] = [];
  const ends: string[] = [];
  const tracer: AccessTracer = {
    startSpan(name, attrs, parent) {
      starts.push([name, attrs, parent]);
      return String(starts.length);
    },
    endSpan(id, result) { ends.push(id + "/" + result.status); },
  };
  const source = { clientKey: "private", createClient: () => ({
    initialize: () => traceAccess("dependency", {}, async () => {}),
    dispose: async () => {},
  }) };
  await withAccessTracer(tracer, async () => {
    const first = traceAccess("first", {}, () => manager.get(source));
    const second = traceAccess("second", {}, () => manager.get(source));
    expect(first).toBe(second);
    await Promise.all([first, second]);
    await manager.get(source);
    await manager.dispose();
  });
  expect(starts).toEqual([
    ["first", {}, undefined],
    ["client.initialize", { clientId: 1, shared: true }, "1"],
    ["second", {}, undefined],
    ["client.reuse", { clientId: 1, ready: false }, "3"],
    ["dependency", {}, "2"],
    ["client.reuse", { clientId: 1, ready: true }, undefined],
    ["client.dispose", { clientId: 1, rollback: false }, undefined],
  ]);
  expect(ends.sort()).toEqual(["1/ok", "2/ok", "3/ok", "4/ok", "5/ok", "6/ok", "7/ok"]);
});

test("overlapping scopes isolate their tracers and restore the outer context", async () => {
  const record = (label: string) => {
    const spans: string[] = [];
    return withAccessTracer({
      startSpan(name, _, parent) { spans.push([parent, name].join("/")); return name; },
      endSpan() {},
    }, () => traceAccess(label, {}, async () => {
      await Promise.resolve();
      await traceAccess("child", {}, async () => {});
      return spans;
    }));
  };
  expect(await Promise.all([record("a"), record("b")])).toEqual([["/a", "a/child"], ["/b", "b/child"]]);
  await traceAccess("unobserved", {}, async completion => { expect(completion).toBeUndefined(); });
});

test("failed initialization reports rollback, excludes raw errors and preserves the rejection", async () => {
  const manager = new ClientManager();
  const failure = Object.assign(new Error("private"), { code: "private: bad value" });
  const results: Array<[string, AccessResult]> = [];
  const tracer: AccessTracer = {
    startSpan(name) { return name; },
    endSpan(id, result) { results.push([id, result]); },
  };
  const pending = withAccessTracer(tracer, () => manager.create({ createClient: () => ({
    initialize: async () => { throw failure; }, dispose: async () => {},
  }) }));
  expect(await pending.catch(error => error)).toBe(failure);
  await manager.dispose();
  expect(results.map(([name, result]) => [name, result.status])).toEqual([
    ["client.dispose", "ok"], ["client.initialize", "failed"],
  ]);
  expect(JSON.stringify(results)).not.toContain("private");
});

test.each(["start", "end"])("a broken %s observer never repeats work or replaces a synchronous failure", phase => {
  let runs = 0;
  const failure = new Error("original");
  const tracer: AccessTracer = {
    startSpan() { if (phase === "start") throw new Error("observer"); return "span"; },
    endSpan() { throw new Error("observer"); },
  };
  expect(() => withAccessTracer(tracer, () => traceAccess("work", {}, () => {
    runs++;
    throw failure;
  }))).toThrow(failure);
  expect(runs).toBe(1);
});
