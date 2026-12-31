import { traceAccess } from "@compforge/harness-common";
import { raceSignal } from "race-signal";
import { TimeoutError, ToolboxError } from "../errors";
import { checkSearch, checkTrace, invalid, type APMPlusSpan, type SpanPage, type SpanSearch,
  type TraceDBReader, type TraceRequest, type TraceSnapshot } from "./model";

type Log = Record<string, unknown>;
type Search = { TopicId: string; StartTime: number; EndTime: number; Query: string;
  Limit: number; Sort: "asc"; HighLight: false; Context?: string };

/** The host owns the regional TLS SDK client, signing and connection pool. */
export interface TLSSearchClient {
  SearchLogs(request: Search, config: { timeout: number; signal: AbortSignal }): Promise<{
    Logs?: Log[]; ListOver?: boolean; Context?: string; ResultStatus?: string; Errors?: unknown[];
  }>;
}

function argument(message: string): never {
  throw new ToolboxError(message, { kind: "invalid_argument" });
}

function term(key: string, value: string): string {
  if (!/^[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*$/.test(key) || !value || /["\\|*?\x00-\x1f]/.test(value)) {
    argument("Invalid TLS search term");
  }
  return key + ':"' + value + '"';
}

function attributes(value: unknown): Log {
  if (value == null || value === "") return {};
  if (typeof value === "string") {
    try { value = JSON.parse(value); } catch { invalid("Invalid TLS span attributes"); }
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid("Invalid TLS span attributes");
  return value as Log;
}

function required(value: unknown): string {
  if (typeof value !== "string" || !value) invalid("Missing TLS span identity");
  return value;
}

function optional(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

function numeric(value: unknown): number | undefined {
  if (value == null || value === "") return;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && /^\d+$/.test(value) && Number.isSafeInteger(Number(value))) return Number(value);
  invalid("Invalid TLS span number");
}

// Keep the low microseconds when converting 19-digit Unix nanoseconds.
function micros(ns: unknown): number {
  if (typeof ns !== "string" || !/^\d+$/.test(ns)) invalid("Invalid TLS span timestamp");
  const us = Number(BigInt(ns) / 1000n);
  if (!Number.isSafeInteger(us)) invalid("Invalid TLS span timestamp");
  return us;
}

// Select at the source so saved snapshots never contain raw headers, query strings or prompts.
const diagnosticKeys = [
  "server.address", "rpc.service", "rpc.method", "http.request.method", "http.response.status_code",
  "http.response.time_to_headers_ms", "http.response.time_to_first_event_ms",
  "error.type", "gen_ai.agent.id", "gen_ai.agent.name", "gen_ai.operation.name", "gen_ai.provider.name",
  "gen_ai.request.model", "gen_ai.tool.name",
];

function project(row: Log): APMPlusSpan {
  const attrs = attributes(row.attributes);
  const duration = numeric(row.duration);
  if (duration === undefined || duration < 0) invalid("Invalid TLS span duration");
  const status = numeric(row.status);
  const metadata: NonNullable<APMPlusSpan["Attributes"]> = {};
  for (const key of diagnosticKeys) {
    const value = attrs[key];
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") metadata[key] = value;
  }
  // Only route templates and the media type cross the snapshot boundary.
  for (const key of ["url.template", "http.route"]) {
    const route = attrs[key];
    if (typeof route === "string" && route.startsWith("/")) metadata[key] = route.split(/[?#]/, 1)[0]!;
  }
  const content = attrs["http.response.header.content-type"] ?? attrs["http.response.header.content_type"];
  const value = Array.isArray(content) && content.length === 1 ? content[0] : content;
  if (typeof value === "string") {
    const media = value.split(";", 1)[0]!.trim().toLowerCase();
    if (/^[a-z0-9!#$%&'*+.^_|~-]+\/[a-z0-9!#$%&'*+.^_|~-]+$/.test(media)) metadata["http.response.header.content-type"] = media;
  }
  const parent = row.parent_span_id;
  if (parent != null && typeof parent !== "string") invalid("Invalid TLS parent span ID");
  return {
    SpanId: required(row.span_id), ParentSpanId: parent && !/^0+$/.test(parent) ? parent : undefined,
    StartTimeMicrosecond: micros(row.start_time), DurationMicroseconds: duration / 1000,
    OperationName: optional(row.operation_name), ServiceName: optional(row.service),
    ServiceType: optional(row.service_type), CallServiceType: optional(row.call_service_type),
    SpanType: optional(row.span_type), Status: status, error: status === 1 || (status !== undefined && status >= 400),
    Attributes: metadata,
    GenAISpanKind: optional(attrs["gen_ai.span.kind"]),
    InputTokens: numeric(attrs["gen_ai.usage.input_tokens"]),
    OutputTokens: numeric(attrs["gen_ai.usage.output_tokens"]),
    TotalTokens: numeric(attrs["gen_ai.usage.total_tokens"]),
  };
}

const hour = 3_600_000;

export class APMPlusReader implements TraceDBReader {
  constructor(private readonly client: TLSSearchClient,
    private readonly options: { topicId: string; timeoutMs: number }) {
    if (!options.topicId?.trim() || !Number.isSafeInteger(options.timeoutMs) || options.timeoutMs <= 0) {
      argument("Expected a TLS span topic and positive timeout");
    }
  }

  /** @spec TLS cursors page through log time. Only exact matching spans consume the caller's limit.
   * @link docs/toolbox/database.md
   */
  async #scan<T>(Query: string, StartTime: number, EndTime: number, limit: number,
    select: (row: Log) => T | undefined, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const timeout = this.options.timeoutMs;
    const deadline = AbortSignal.timeout(timeout);
    const abort = signal ? AbortSignal.any([signal, deadline]) : deadline;
    const rows: T[] = [];
    const request: Search = { TopicId: this.options.topicId, StartTime, EndTime, Query,
      Sort: "asc", HighLight: false, Limit: Math.min(limit + 1, 100) };
    try {
      for (;;) {
        abort.throwIfAborted();
        const page = await traceAccess("tracedb.apmplus", { operation: "SearchLogs", timeout },
          () => raceSignal(this.client.SearchLogs({ ...request }, { timeout, signal: abort }), abort), signal);
        abort.throwIfAborted();
        if (!Array.isArray(page?.Logs) || typeof page.ListOver !== "boolean" || page.Errors?.length) {
          invalid("Invalid TLS search page");
        }
        for (const log of page.Logs) {
          if (!log || typeof log !== "object") invalid("Invalid TLS log");
          const row = select(log);
          if (row === undefined) continue;
          if (rows.length === limit) return { rows, truncated: true };
          rows.push(row);
        }
        if (page.ResultStatus && page.ResultStatus !== "complete") return { rows, truncated: true };
        if (page.ListOver) return { rows, truncated: false };
        if (typeof page.Context !== "string" || !page.Context || page.Context === request.Context) {
          invalid("Invalid TLS pagination cursor");
        }
        request.Context = page.Context;
      }
    } catch (cause) {
      signal?.throwIfAborted();
      if (cause instanceof ToolboxError) throw cause;
      const error = cause as { response?: { status?: number }; code?: string };
      if (deadline.aborted || error?.code === "ECONNABORTED" || error?.code === "ETIMEDOUT") {
        throw new TimeoutError("TLS search timed out", { cause });
      }
      const status = error?.response?.status;
      const kind = status === 401 ? "authentication_failed" : status === 403 ? "permission_denied"
        : status === 429 ? "limit_exceeded" : status === 408 || status === 504 ? "timeout" : "operation_failed";
      throw new ToolboxError("TLS search failed", { kind, code: status, cause });
    }
  }

  async listSpans(query: SpanSearch, signal?: AbortSignal): Promise<SpanPage> {
    checkSearch(query);
    const tags = Object.entries(query.tags ?? {});
    const filter = tags.map(([key, value]) => term("attributes." + key, value)).join(" AND ") || "*";
    const start = query.start * 1000, end = query.end * 1000;
    // TLS timestamps may reflect export after span completion. Recheck the original half-open window.
    const { rows, truncated } = await this.#scan(filter, start, end + hour, query.limit, row => {
      const startMs = micros(row.start_time) / 1000;
      if (startMs < start || startMs >= end) return;
      const attrs = attributes(row.attributes);
      for (const [key, value] of tags) {
        const tag = attrs[key];
        if (!Object.hasOwn(attrs, key) || tag == null || typeof tag === "object" || String(tag) !== value) return;
      }
      return { traceId: required(row.trace_id), spanId: required(row.span_id), startMs };
    }, signal);
    return { matches: rows, truncated };
  }

  async getTrace(request: TraceRequest, signal?: AbortSignal): Promise<TraceSnapshot> {
    checkTrace(request);
    const { traceId, suggestTime, maxSpans } = request;
    const now = Date.now();
    const start = suggestTime === undefined ? now - 24 * hour : suggestTime * 1000 - hour;
    const end = suggestTime === undefined ? now : suggestTime * 1000 + hour;
    const { rows, truncated } = await this.#scan(term("trace_id", traceId), Math.max(start, 0), end, maxSpans,
      row => required(row.trace_id) === traceId ? project(row) : undefined, signal);
    return { kind: "apmplus", traceId, spans: rows, truncated };
  }
}
