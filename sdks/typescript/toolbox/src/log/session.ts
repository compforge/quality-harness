import { randomUUID } from "node:crypto";
import { clientKey, type Client, type LogCaptureOptions, type LogCaptureResult } from "@compforge/harness-common";
import { ConcurrencyPool } from "../concurrency";
import { LogByteBudget } from "./budget";
import { LogReplay } from "./replay";
import { logTimestampNanos } from "./timestamp";

/**
 * @spec A session belongs to one source. Only stable instances with absolute windows share a read.
 * @rule Limit network work once. Replay structured records to each sink independently.
 * @see {@link repo://docs/toolbox/observability.md}
 */
export class LogCaptureSession implements Client {
  readonly #replay: LogReplay;
  readonly #controller = new AbortController();
  readonly #signal: AbortSignal;

  constructor(private readonly pool: ConcurrencyPool, private readonly budget: LogByteBudget, private readonly root: AbortSignal) {
    this.#signal = AbortSignal.any([root, this.#controller.signal]);
    this.#replay = new LogReplay(this.#signal);
  }

  initialize() { return this.#replay.initialize(); }

  capture(instance: string | undefined, options: LogCaptureOptions,
    read: (bounded: LogCaptureOptions) => Promise<LogCaptureResult>): Promise<LogCaptureResult> {
    const { sinceTime, untilTime, tail, maxBytes, timeoutMs, signal, onRecord } = options;
    signal?.throwIfAborted();
    const from = sinceTime === undefined ? undefined : logTimestampNanos(sinceTime);
    const to = untilTime === undefined ? undefined : logTimestampNanos(untilTime);
    if ((sinceTime !== undefined && from === undefined) || (untilTime !== undefined && to === undefined)
      || (from !== undefined && to !== undefined && from > to)) throw new RangeError("Invalid log time window");
    if (![maxBytes, timeoutMs].every(n => Number.isSafeInteger(n) && n > 0) || timeoutMs > 2_147_483_647
      || (tail !== undefined && (!Number.isSafeInteger(tail) || tail < 0))) throw new RangeError("Invalid log capture limits");

    // A caller-specific cancellation scope must never cancel a sibling's network read.
    const shared = !signal || signal === this.root;
    const key = instance && from !== undefined && to !== undefined && shared
      ? clientKey("log", { instance, from: String(from), to: String(to), tail, maxBytes, timeoutMs })
      : randomUUID();
    return this.#replay.capture(key, onRecord, async emit => {
      let unknownTime = false;
      const result = await this.#bounded({ ...options, onRecord(record) {
        if (from !== undefined || to !== undefined) {
          const time = record.timestamp ? logTimestampNanos(record.timestamp) : undefined;
          if (time === undefined) unknownTime = true;
          else if ((from !== undefined && time < from) || (to !== undefined && time > to)) return;
        }
        emit(JSON.stringify(record));
      } }, read);
      return unknownTime && result.captureStatus === "complete"
        ? { ...result, captureStatus: "partial", reason: "unknown_timestamp" } : result;
    });
  }

  async #bounded(options: LogCaptureOptions,
    read: (bounded: LogCaptureOptions) => Promise<LogCaptureResult>): Promise<LogCaptureResult> {
    const parent = options.signal ? AbortSignal.any([this.#signal, options.signal]) : this.#signal;
    const queued = performance.now();
    let acquired: number | undefined;
    // @rule Only the parent deadline spans admission. A slow sibling cannot spend this read's timeout.
    try {
      return await this.pool.run<LogCaptureResult>(async () => {
        acquired = performance.now();
        const reserved = await this.budget.reserve(options.maxBytes, parent);
        const started = performance.now();
        const waits = { queueMs: Math.round(acquired - queued), budgetWaitMs: Math.round(started - acquired) };
        if (!reserved) return { ...waits, captureStatus: "unavailable", reason: "total_byte_budget", bytesRead: 0 };
        const deadline = new AbortController();
        const timer = setTimeout(() => deadline.abort(), options.timeoutMs);
        const signal = AbortSignal.any([parent, deadline.signal]);
        let used = 0;
        try {
          parent.throwIfAborted();
          // A failing backend may have used all reserved bytes before losing the response.
          used = reserved;
          let result: LogCaptureResult;
          try {
            result = await read({ ...options, signal, maxBytes: reserved });
            if (!Number.isSafeInteger(result.bytesRead) || result.bytesRead < 0) throw new RangeError("Invalid log byte count");
            used = result.bytesRead;
          } catch (error) {
            if (!deadline.signal.aborted && !parentTimedOut(parent)) throw error;
            result = { captureStatus: "unavailable", bytesRead: 0 };
          }
          const timing = { ...waits, readMs: Math.round(performance.now() - started) };
          if (deadline.signal.aborted || parentTimedOut(parent)) {
            return { ...result, ...timing, captureStatus: "unavailable", reason: "timeout", timeoutStage: "read" };
          }
          if (result.captureStatus === "complete" && used > reserved) {
            return { ...result, ...timing, captureStatus: "partial", reason: "byte_limit" };
          }
          return { ...result, ...timing, timeoutStage: result.reason === "timeout" ? "read" : result.timeoutStage };
        } finally {
          clearTimeout(timer);
          this.budget.settle(reserved, used);
        }
      }, parent);
    } catch (error) {
      if (!parentTimedOut(parent)) throw error;
      const now = performance.now();
      return { captureStatus: "unavailable", reason: "timeout", bytesRead: 0,
        timeoutStage: acquired === undefined ? "queue" : "budget",
        queueMs: Math.round((acquired ?? now) - queued),
        budgetWaitMs: acquired === undefined ? undefined : Math.round(now - acquired) };
    }
  }

  dispose() {
    this.#controller.abort();
    return this.#replay.dispose();
  }
}

function parentTimedOut(signal: AbortSignal): boolean {
  return signal.aborted && (signal.reason?.name === "TimeoutError" || signal.reason?.kind === "timeout");
}
