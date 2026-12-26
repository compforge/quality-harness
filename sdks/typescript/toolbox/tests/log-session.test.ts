import { expect, test } from "bun:test";
import type { LogCaptureOptions, LogRecord } from "@compforge/harness-common";
import { LogCaptureSession, LogByteBudget } from "../src/log";
import { ConcurrencyPool } from "../src/concurrency";

const options: LogCaptureOptions = {
  sinceTime: "2026-01-01T00:00:00Z", untilTime: "2026-01-01T01:00:00Z",
  timeoutMs: 1000, maxBytes: 10, onRecord: () => {},
};

test("structured records keep unknown time and multiline content across independent replay sinks", async () => {
  const session = new LogCaptureSession(new ConcurrencyPool(1), new LogByteBudget(10), new AbortController().signal);
  await session.initialize();
  const records: LogRecord[] = [];
  const record = { sequence: 42, stream: "stderr", message: "a\nb" };
  let reads = 0;
  const read = async (input: LogCaptureOptions) => {
    reads++;
    input.onRecord(record);
    return { captureStatus: "partial" as const, bytesRead: 10, reason: "unknown_timestamp" };
  };
  try {
    const broken = session.capture("one", { ...options, onRecord() { throw new Error("sink failed"); } }, read);
    const replay = session.capture("one", { ...options, onRecord: item => records.push(item) }, read);
    await expect(broken).rejects.toThrow("sink failed");
    expect(await replay).toMatchObject({ reused: true, reason: "unknown_timestamp", bytesRead: 0 });
    expect(records).toEqual([record]);
    expect(await session.capture("two", options, read)).toMatchObject({ reason: "total_byte_budget" });
    expect(reads).toBe(1);
  } finally { await session.dispose(); }
});

test("budget waits honor deadlines, return unused bytes and isolate caller cancellation", async () => {
  const budget = new LogByteBudget(10);
  const session = new LogCaptureSession(new ConcurrencyPool(2), budget, new AbortController().signal);
  await session.initialize();
  let reads = 0;
  const read = async () => { reads++; return { captureStatus: "complete" as const, bytesRead: 1 }; };
  try {
    const reserved = await budget.reserve(10);
    const expired = await session.capture("one", { ...options, timeoutMs: 15 }, read);
    expect(expired).toMatchObject({ captureStatus: "unavailable", reason: "timeout" });
    const cancel = new AbortController();
    const waiting = session.capture("one", { ...options, signal: cancel.signal }, read);
    cancel.abort(new Error("caller stopped"));
    await expect(waiting).rejects.toThrow("caller stopped");
    expect(reads).toBe(0);
    budget.settle(reserved, 0);
    for (let i = 0; i < 2; i++) {
      await session.capture(undefined, options, read);
      await session.capture("one", { ...options, untilTime: undefined }, read);
    }
    expect(reads).toBe(4);
    expect(() => session.capture("one", { ...options, sinceTime: "invalid" }, read)).toThrow("window");
  } finally { await session.dispose(); }
});

test("windows compare nanoseconds, retain untimed evidence and make incomplete coverage explicit", async () => {
  const session = new LogCaptureSession(new ConcurrencyPool(1), new LogByteBudget(100), new AbortController().signal);
  await session.initialize();
  const records: LogRecord[] = [];
  try {
    const result = await session.capture("instance", { ...options, onRecord: r => records.push(r) }, async input => {
      input.onRecord({ message: "early", timestamp: "2025-12-31T23:59:59.999999999Z" });
      input.onRecord({ message: "start", timestamp: options.sinceTime });
      input.onRecord({ message: "end", timestamp: options.untilTime });
      input.onRecord({ message: "late", timestamp: "2026-01-01T01:00:00.000000001Z" });
      input.onRecord({ message: "unknown" });
      return { captureStatus: "complete", bytesRead: 5 };
    });
    expect(records.map(r => r.message)).toEqual(["start", "end", "unknown"]);
    expect(result).toMatchObject({ captureStatus: "partial", reason: "unknown_timestamp" });
  } finally { await session.dispose(); }
});
