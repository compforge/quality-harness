import type { Client } from "./client.js";
import type { ClientManager } from "./client-manager.js";
import type { DataSource } from "./datasource.js";

/** One source record. Missing source time stays unknown, including during replay. */
export interface LogRecord {
  readonly message: string;
  readonly timestamp?: string;
  readonly stream?: string;
  readonly sequence?: number;
}

export interface LogCaptureOptions {
  /** Inclusive RFC3339 boundaries. An absent boundary leaves that side open. */
  readonly sinceTime?: string;
  readonly untilTime?: string;
  readonly tail?: number;
  readonly maxBytes: number;
  /** Starts when both a concurrency slot and bytes are available. Use signal for the overall deadline. */
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
  readonly onRecord: (record: LogRecord) => void;
}

export interface LogCaptureResult {
  readonly captureStatus: "complete" | "partial" | "unavailable" | "skipped";
  /** Elapsed phases of the shared capture. An absent readMs means no backend callback ran. */
  readonly queueMs?: number;
  readonly budgetWaitMs?: number;
  readonly readMs?: number;
  readonly timeoutStage?: "queue" | "budget" | "read";
  /** A backend may reject an instance before the log request is sent. */
  readonly readStarted?: boolean;
  readonly reason?: string;
  /** Network bytes charged to this consumer. Replaying a snapshot costs zero. */
  readonly bytesRead: number;
  readonly reused?: boolean;
}

/**
 * @spec A client reads one backend-specific target per call and emits records in source order.
 * @rule Delivery is provisional until the final status verifies attribution. Unknown time coverage
 * or truncation must never count as complete coverage of a requested window.
 * @see {@link repo://docs/toolbox/observability.md}
 */
export interface LogClient<Target> extends Client {
  capture(target: Target, options: LogCaptureOptions): Promise<LogCaptureResult>;
}

/** One access identity can read many targets. Client reuse does not imply snapshot reuse. */
export abstract class LogDataSource<Target, C extends LogClient<Target> = LogClient<Target>> implements DataSource<C> {
  abstract readonly kind: string;
  abstract readonly clientKey: string;
  readonly description?: string;
  id(): string { return this.clientKey; }
  abstract createClient(clients: Pick<ClientManager, "get">, signal: AbortSignal): C;
}
