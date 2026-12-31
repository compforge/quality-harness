import { ToolboxError } from "../errors";

/** Discovery window in whole Unix seconds, inclusive start and exclusive end. */
export interface SpanSearch {
  start: number;
  end: number;
  tags?: Readonly<Record<string, string>>;
  limit: number;
}
export interface SpanMatch { traceId: string; spanId: string; startMs: number }
export interface SpanPage { matches: SpanMatch[]; truncated: boolean }
export interface TraceRequest {
  traceId: string;
  /** Unix seconds. Omit to search without a time hint. */
  suggestTime?: number;
  maxSpans: number;
}

/** Explicit projection. Event tags, exception messages, headers and GenAI bodies stay out of snapshots. */
export interface APMPlusSpan {
  SpanId: string;
  ParentSpanId?: string;
  StartTimeMicrosecond?: number;
  StartTimeMillisecond?: number;
  DurationMicroseconds: number;
  OperationName?: string;
  ServiceName?: string;
  ServiceType?: string;
  CallServiceType?: string;
  SpanType?: string;
  Status?: number;
  /** Scalar metadata selected at the reader boundary. Never copy a raw vendor attribute map here. */
  Attributes?: Record<string, string | number | boolean>;
  GenAISpanKind?: string;
  InputTokens?: number;
  OutputTokens?: number;
  TotalTokens?: number;
  error: boolean;
}

/** @spec One bounded, serializable observation. A provider count alone cannot establish completeness.
 * @link docs/toolbox/database.md
 */
export type TraceSnapshot = { traceId: string; truncated: boolean } & (
  | { kind: "jaeger"; spans: Record<string, unknown>[] }
  | { kind: "apmplus"; spans: APMPlusSpan[]; reportedCount?: number }
);

export interface TraceDBReader {
  listSpans(query: SpanSearch, signal?: AbortSignal): Promise<SpanPage>;
  getTrace(request: TraceRequest, signal?: AbortSignal): Promise<TraceSnapshot>;
}

export function checkSearch({ start, end, limit }: SpanSearch): void {
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start ||
      !Number.isSafeInteger(limit) || limit <= 0) {
    throw new ToolboxError("Span search requires a valid time window and positive limit", { kind: "invalid_argument" });
  }
}

export function checkTrace({ traceId, maxSpans, suggestTime = 0 }: TraceRequest): void {
  if (!traceId.trim() || !Number.isSafeInteger(maxSpans) || maxSpans <= 0 ||
      !Number.isSafeInteger(suggestTime) || suggestTime < 0) {
    throw new ToolboxError("Expected trace ID, positive maxSpans and optional Unix seconds", { kind: "invalid_argument" });
  }
}

export function invalid(message: string): never {
  throw new ToolboxError(message, { kind: "invalid_response" });
}
