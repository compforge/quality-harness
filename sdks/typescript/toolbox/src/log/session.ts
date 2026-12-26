import { randomUUID } from "node:crypto";
import { clientKey, type Client, type LogCaptureOptions, type LogCaptureResult } from "@compforge/harness-common";
import { ConcurrencyPool } from "../concurrency";
import { LogByteBudget } from "./budget";
import { LogReplay } from "./replay";
import { logTimestampNanos } from "./timestamp";

/**
 * @spec A session belongs to one source. Only stable instances with absolute windows share a read.
 * @rule Limit network work once. Replay structured records to each sink independently.
 * @see {@link repo://docs/toolbox.md}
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
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), options.timeoutMs);
    const signal = AbortSignal.any([this.#signal, deadline.signal, ...(options.signal ? [options.signal] : [])]);
    try {
      return await this.pool.run<LogCaptureResult>(async () => {
        const reserved = await this.budget.reserve(options.maxBytes, signal);
        if (!reserved) return { captureStatus: "unavailable", reason: "total_byte_budget", bytesRead: 0 };
        let used = 0;
        try {
          signal.throwIfAborted();
          // A failing backend may have used all reserved bytes before losing the response.
          used = reserved;
          const result = await read({ ...options, signal, maxBytes: reserved });
          if (!Number.isSafeInteger(result.bytesRead) || result.bytesRead < 0) throw new RangeError("Invalid log byte count");
          used = result.bytesRead;
          if (deadline.signal.aborted) return { ...result, captureStatus: "unavailable", reason: "timeout" };
          if (result.captureStatus === "complete" && used > reserved) {
            return { ...result, captureStatus: "partial", reason: "byte_limit" };
          }
          return result;
        } finally { this.budget.settle(reserved, used); }
      }, signal);
    } catch (error) {
      if (!deadline.signal.aborted) throw error;
      return { captureStatus: "unavailable", reason: "timeout", bytesRead: 0 };
    } finally { clearTimeout(timer); }
  }

  dispose() {
    this.#controller.abort();
    return this.#replay.dispose();
  }
}
