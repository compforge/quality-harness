import { withAccessTracer, type AccessAttributes, type AccessResult, type AccessTracer } from "@compforge/harness-common";
import { expect, test } from "bun:test";
import type { Connection } from "mysql2/promise";
import { setImmediate } from "node:timers/promises";
import { ConcurrencyPool } from "../src/concurrency";
import { MysqlDatabase } from "../src/db/mysql";
import { Transport } from "../src/transport";

function recorder() {
  const started: Array<{ name: string; attributes: Readonly<AccessAttributes>; parent?: string }> = [];
  const ended: Array<[string, AccessResult]> = [];
  const tracer: AccessTracer = {
    startSpan(name, attributes, parent) { return String(started.push({ name, attributes, parent })); },
    endSpan(id, result) { ended.push([id, result]); },
  };
  return { tracer, started, ended };
}

test("trace distinguishes a direct handshake failure from mapping and exposes the selected fallback once", async () => {
  const log = recorder();
  const target = { host: "private.host", port: 3306, database: "private_db", user: "private_user", password: "private_password" };
  const db = new MysqlDatabase([
    { kind: "tcp", name: "port-forward", connect: async endpoint => endpoint },
    { kind: "tcp", name: "pod-relay", connect: async () => ({ host: "localhost", port: 12345 }) },
  ], { connectTimeoutMs: 500, queryTimeoutMs: 500 }, async options => {
    if (options.host === target.host) throw Object.assign(new Error("private message"), { code: "ETIMEDOUT" });
    return { destroy() {}, connection: { stream: { destroy() {} } } } as unknown as Connection;
  });
  await withAccessTracer(log.tracer, async () => {
    try {
      await db.initialize(target);
      await db.initialize(target);
    } finally { await db.close(); }
  });
  expect(log.started).toMatchObject([
    { name: "transport.acquire", attributes: { operation: "MySQL connection", routes: 2, timeoutMs: 1000 } },
    { name: "connection.attempt", parent: "1", attributes: { route: "port-forward", attempt: 1 } },
    { name: "connection.attempt", parent: "1", attributes: { route: "pod-relay", attempt: 2 } },
  ]);
  expect(log.ended).toMatchObject([
    ["2", { status: "failed", errorCode: "ETIMEDOUT", attributes: { transport: "direct" } }],
    ["3", { status: "ok", attributes: { transport: "pod-relay" } }],
    ["1", { status: "ok" }],
  ]);
  for (const [, result] of log.ended.slice(0, 2)) {
    expect(result.attributes.mappingMs).toBeLessThanOrEqual(result.durationMs);
  }
  expect(JSON.stringify(log)).not.toContain("private");
});

test.each(["timeout", "cancel"] as const)("a blocked attempt ends exactly once at %s, before late rollback", async mode => {
  const log = recorder();
  const transport = new Transport([{ kind: "tcp", name: "direct", connect: async endpoint => endpoint }]);
  const controller = new AbortController();
  let release!: () => void;
  let closed = 0;
  const pending = withAccessTracer(log.tracer, () => transport.acquire<number>({
    name: "test", signal: controller.signal, connectTimeoutMs: mode === "timeout" ? 20 : 5000,
    open: () => new Promise(resolve => { release = () => resolve({ transport: "direct", connection: 1 }); }),
    close: () => { closed++; }, retryReason: () => undefined,
  }));
  if (mode === "cancel") controller.abort(new Error("stop"));
  try {
    const error = await pending.catch(error => error);
    if (mode === "cancel") expect(error).toBe(controller.signal.reason);
    else expect(error).toMatchObject({ code: "ETIMEDOUT" });
    const result = mode === "cancel" ? { status: "cancelled" } : { status: "failed", errorCode: "ETIMEDOUT" };
    expect(log.ended).toMatchObject([["2", result], ["1", result]]);
    expect(closed).toBe(0);
  } finally { release(); await transport.dispose(); }
  expect(closed).toBe(1);
  expect(log.ended).toHaveLength(2);
});

test("only contended slots create wait spans and queued cancellation keeps its reason", async () => {
  const log = recorder();
  const pool = new ConcurrencyPool(1);
  const controller = new AbortController();
  await withAccessTracer(log.tracer, async () => {
    const owner = pool.run(() => setImmediate());
    const queued = pool.run(async () => 1, controller.signal);
    const waiting = pool.run(async () => 2);
    controller.abort(new Error("stopped"));
    expect(await queued.catch(error => error)).toBe(controller.signal.reason);
    await owner;
    expect(await waiting).toBe(2);
  });
  expect(log.started).toMatchObject([
    { name: "concurrency.wait", attributes: { concurrency: 1, ahead: 0 } },
    { name: "concurrency.wait", attributes: { concurrency: 1, ahead: 1 } },
  ]);
  expect(log.ended).toMatchObject([["1", { status: "cancelled" }], ["2", { status: "ok" }]]);
});
