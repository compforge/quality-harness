import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { Client, LogCaptureResult, LogRecord } from "@compforge/harness-common";
import { LogCaptureFile } from "./capture-file";

interface CaptureSource {
  file: LogCaptureFile;
  result: Promise<LogCaptureResult>;
}

/** One writer per stable snapshot. Readers have independent cursors, sinks and failures. */
export class LogReplay implements Client {
  readonly #sources = new Map<string, CaptureSource>();
  readonly #consumers = new Set<Promise<unknown>>();
  #directory?: string;
  #disposal?: Promise<void>;

  constructor(private readonly signal: AbortSignal) {}

  async initialize(): Promise<void> {
    this.signal.throwIfAborted();
    if (this.#disposal) throw new Error("Log capture session disposed");
    this.#directory ??= mkdtempSync(join(tmpdir(), "harness-log-sources-"));
  }

  capture(key: string, onRecord: (record: LogRecord) => void, read: (emit: (line: string) => void) => Promise<LogCaptureResult>): Promise<LogCaptureResult> {
    this.signal.throwIfAborted();
    if (!this.#directory || this.#disposal) throw new Error("Log capture session is not active");
    let source = this.#sources.get(key);
    const reused = source !== undefined;
    if (!source) {
      const file = new LogCaptureFile(join(this.#directory, `${randomUUID()}.log`));
      const result = Promise.resolve().then(async () => {
        try { return await read(line => file.append(line)); }
        finally { file.finish(); }
      });
      // The consumer follows the spool before awaiting the result; observe early rejection in the meantime.
      void result.catch(() => {});
      source = { file, result };
      this.#sources.set(key, source);
    }
    const pending = this.#consume(source, onRecord, reused);
    this.#consumers.add(pending);
    void pending.then(() => this.#consumers.delete(pending), () => this.#consumers.delete(pending));
    return pending;
  }

  async #consume(source: CaptureSource, onRecord: (record: LogRecord) => void, reused: boolean): Promise<LogCaptureResult> {
    await source.file.follow(line => onRecord(JSON.parse(line)));
    const result = await source.result;
    return reused ? { ...result, bytesRead: 0, reused } : result;
  }

  dispose(): Promise<void> {
    return this.#disposal ??= (async () => {
      await Promise.allSettled([...this.#sources.values()].map(source => source.result));
      await Promise.allSettled(this.#consumers);
      for (const source of this.#sources.values()) source.file.close();
      this.#sources.clear();
      if (this.#directory) rmSync(this.#directory, { recursive: true, force: true });
    })();
  }
}
