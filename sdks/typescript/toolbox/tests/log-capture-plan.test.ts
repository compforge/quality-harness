import { expect, test } from "bun:test";
import type { LogCaptureOptions } from "@compforge/harness-common";
import { ConcurrencyPool } from "../src/concurrency";
import { LogByteBudget, LogCaptureSession } from "../src/log";

const options: LogCaptureOptions = { sinceTime: "2026-01-01T00:00:00Z", untilTime: "2026-01-02T00:00:00Z",
  maxBytes: 8, timeoutMs: 5000, onRecord: () => {} };

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

test("late and completed consumers replay all multiline records across file blocks, charging only one read", async () => {
  const session = new LogCaptureSession(new ConcurrencyPool(1), new LogByteBudget(1_000_000), new AbortController().signal);
  await session.initialize();
  const release = deferred(), hitA = deferred(), hitB = deferred();
  const lines = Array.from({ length: 8000 }, (_, i) => "第 " + i + " 行\n多字节日志");
  const a: string[] = [], b: string[] = [], c: string[] = [];
  let reads = 0;
  const capture = (sink: string[], hit?: () => void) => session.capture("worker",
    { ...options, maxBytes: 1_000_000, onRecord: record => { sink.push(record.message); hit?.(); } }, async input => {
      reads++;
      input.onRecord({ message: lines[0]! });
      await release.promise;
      for (const message of lines.slice(1)) input.onRecord({ message });
      return { captureStatus: "partial", bytesRead: 400000, reason: "idle_timeout" };
    });
  try {
    const first = capture(a, hitA.resolve);
    await hitA.promise;
    const second = capture(b, hitB.resolve);
    await hitB.promise;
    expect(b).toEqual([lines[0]!]);
    release.resolve();
    const results = await Promise.all([first, second, capture(c)]);
    expect(reads).toBe(1);
    expect([a, b, c]).toEqual([lines, lines, lines]);
    expect(results.map(r => r.bytesRead)).toEqual([400000, 0, 0]);
    expect(results.every(r => r.captureStatus === "partial" && r.reason === "idle_timeout")).toBeTrue();
    await session.dispose();
    expect(() => capture(c)).toThrow();
  } finally { release.resolve(); await session.dispose(); }
});

test("bounded concurrent reads exhaust the total budget while replay remains available", async () => {
  const session = new LogCaptureSession(new ConcurrencyPool(2), new LogByteBudget(10), new AbortController().signal);
  await session.initialize();
  const limits: number[] = [];
  const capture = (id: string) => session.capture(id, options, async input => {
    limits.push(input.maxBytes);
    return { captureStatus: "complete", bytesRead: input.maxBytes };
  });
  try {
    const results = await Promise.all(["a", "b", "c"].map(capture));
    expect(results.map(r => r.captureStatus)).toEqual(["complete", "complete", "unavailable"]);
    expect(results[2]?.reason).toBe("total_byte_budget");
    expect(await capture("a")).toMatchObject({ reused: true, bytesRead: 0 });
    expect(limits).toEqual([8, 2]);
  } finally { await session.dispose(); }
});

test("unused reservations return to waiting captures", async () => {
  const session = new LogCaptureSession(new ConcurrencyPool(2), new LogByteBudget(8), new AbortController().signal);
  await session.initialize();
  const limits: number[] = [];
  const started = deferred(), release = deferred();
  const capture = (id: string) => session.capture(id, options, async input => {
    limits.push(input.maxBytes);
    if (id === "first") { started.resolve(); await release.promise; }
    return { captureStatus: "complete", bytesRead: 2 };
  });
  try {
    const first = capture("first");
    await started.promise;
    const second = capture("second");
    await Bun.sleep(1);
    expect(limits).toEqual([8]);
    release.resolve();
    await Promise.all([first, second]);
    expect(limits).toEqual([8, 6]);
  } finally { release.resolve(); await session.dispose(); }
});

test("root cancellation drains active captures and replays while queued work never starts", async () => {
  const controller = new AbortController();
  const pool = new ConcurrencyPool(1);
  const session = new LogCaptureSession(pool, new LogByteBudget(20), controller.signal);
  await session.initialize();
  const started = deferred(), release = deferred();
  const ids: string[] = [], messages: string[] = [];
  const capture = (id: string) => session.capture(id,
    { ...options, onRecord: r => messages.push(r.message) }, async input => {
      ids.push(id);
      input.onRecord({ message: "partial" });
      started.resolve();
      await release.promise;
      return { captureStatus: "partial", bytesRead: 7 };
    });
  try {
    const first = capture("first");
    await started.promise;
    const sibling = capture("first");
    const queued = capture("queued");
    controller.abort(new Error("stopped"));
    release.resolve();
    await expect(queued).rejects.toThrow("stopped");
    const results = await Promise.all([first, sibling]);
    expect(results.map(r => r.bytesRead)).toEqual([7, 0]);
    expect(ids).toEqual(["first"]);
    expect(messages).toEqual(["partial", "partial"]);
    expect(await pool.run(async () => "released")).toBe("released");
  } finally { release.resolve(); await session.dispose(); }
});
