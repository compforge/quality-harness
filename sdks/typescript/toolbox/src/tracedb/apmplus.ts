import { traceAccess } from "@compforge/harness-common";
import { raceSignal } from "race-signal";
import { GetTraceDetailCommand, ListSpanCommand, type APMPLUSSERVERClient,
  type GetTraceDetailCommandOutput } from "@volcengine/apmplusserver";
import { TimeoutError, ToolboxError } from "../errors";
import { checkSearch, checkTrace, invalid, type APMPlusSpan, type SpanPage, type SpanSearch,
  type TraceDBReader, type TraceRequest, type TraceSnapshot } from "./model";

type Detail = NonNullable<NonNullable<GetTraceDetailCommandOutput["Result"]>["Trace"]>;
type Brief = NonNullable<Detail["SpanList"]>[number];

function project(span: Brief, errors: Set<string>): APMPlusSpan {
  const { SpanId, ParentSpanId, StartTimeMicrosecond, StartTimeMillisecond, DurationMicroseconds,
    OperationName, ServiceName, ServiceType, CallServiceType, SpanType, Status,
    GenAISpanKind, InputTokens, OutputTokens, TotalTokens } = span;
  if (typeof SpanId !== "string" || !SpanId || (ParentSpanId != null && typeof ParentSpanId !== "string") ||
      !Number.isFinite(StartTimeMicrosecond ?? StartTimeMillisecond) ||
      DurationMicroseconds === undefined || !Number.isFinite(DurationMicroseconds) || DurationMicroseconds < 0) {
    invalid("Invalid APMPlus span identity or timing");
  }
  return { SpanId, ParentSpanId, StartTimeMicrosecond, StartTimeMillisecond, DurationMicroseconds,
    OperationName, ServiceName, ServiceType, CallServiceType, SpanType, Status,
    GenAISpanKind, InputTokens, OutputTokens, TotalTokens,
    error: errors.has(SpanId) || !!span.ErrorInfoList?.length };
}

/** Borrow the host's signed regional SDK client. A ListSpan project filter cannot scope GetTraceDetail. */
export class APMPlusReader implements TraceDBReader {
  constructor(private readonly client: Pick<APMPLUSSERVERClient, "send">,
    private readonly options: { timeoutMs: number; projectName?: string }) {
    if (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs <= 0) {
      throw new ToolboxError("Expected a positive APMPlus timeout", { kind: "invalid_argument" });
    }
  }

  async #send<T>(
    operation: "ListSpan" | "GetTraceDetail",
    send: (options: { abortSignal: AbortSignal; timeout: number }) => Promise<{ Result?: T }>,
    signal?: AbortSignal,
  ): Promise<T> {
    signal?.throwIfAborted();
    const timeout = this.options.timeoutMs;
    const deadline = AbortSignal.timeout(timeout);
    const abortSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
    try {
      const output = await traceAccess("tracedb.apmplus", { operation, timeout },
        () => raceSignal(send({ abortSignal, timeout }), abortSignal), signal);
      abortSignal.throwIfAborted();
      if (!output.Result) invalid("Missing APMPlus result");
      return output.Result;
    } catch (cause) {
      signal?.throwIfAborted();
      if (deadline.aborted) throw new TimeoutError("APMPlus read timed out", { cause });
      if (cause instanceof ToolboxError) throw cause;
      const status = cause instanceof Error && "status" in cause && typeof cause.status === "number" ? cause.status : undefined;
      const kind = status === 401 ? "authentication_failed" : status === 403 ? "permission_denied"
        : status === 429 ? "limit_exceeded" : status === 408 || status === 504 ? "timeout" : "operation_failed";
      throw new ToolboxError("APMPlus read failed", { kind, code: status, cause });
    }
  }

  async listSpans(query: SpanSearch, signal?: AbortSignal): Promise<SpanPage> {
    checkSearch(query);
    const matches: SpanPage["matches"] = [];
    const TagFilters = Object.entries(query.tags ?? {}).map(([Key, value]) => ({ Key, Values: [value] }));
    for (let offset = 0; offset <= query.limit;) {
      const limit = Math.min(100, query.limit + 1 - offset);
      const response = await this.#send("ListSpan", options => this.client.send(new ListSpanCommand({
        StartTime: query.start, EndTime: query.end, Offset: offset, Limit: limit,
        ProjectName: this.options.projectName, Filters: [], TagFilters, Order: "ASC",
        OrderBy: "start_time_millisecond", MinCallCostMillisecond: 0, MaxCallCostMillisecond: 0,
      }), options), signal);
      if (!Array.isArray(response.SpanList)) invalid("Missing APMPlus span list");
      for (const span of response.SpanList) {
        const startMs = span.StartTimeMillisecond ?? (span.StartTimeMicrosecond ?? NaN) / 1000;
        if (typeof span.TraceId !== "string" || !span.TraceId || typeof span.SpanId !== "string" ||
            !span.SpanId || !Number.isFinite(startMs)) invalid("Invalid APMPlus span match");
        if (startMs < query.start * 1000 || startMs >= query.end * 1000) continue;
        if (matches.length === query.limit) return { matches, truncated: true };
        matches.push({ traceId: span.TraceId, spanId: span.SpanId, startMs });
      }
      offset += response.SpanList.length;
      if (response.SpanList.length < limit) return { matches, truncated: false };
    }
    return { matches, truncated: true };
  }

  async getTrace(request: TraceRequest, signal?: AbortSignal): Promise<TraceSnapshot> {
    checkTrace(request);
    const { traceId, suggestTime = 0, maxSpans } = request;
    const { Trace, Summary, Msg } = await this.#send("GetTraceDetail", options =>
      this.client.send(new GetTraceDetailCommand({ TraceId: traceId, SuggestTime: suggestTime }), options), signal);
    if (!Trace && Msg === "No data was found in the query") {
      return { kind: "apmplus", traceId, spans: [], truncated: false };
    }
    if (Trace?.TraceId !== traceId || !Array.isArray(Trace.SpanList)) invalid("Unexpected APMPlus trace or span list");
    const errors = new Set(Summary?.ErrorSpanIds);
    return { kind: "apmplus", traceId, reportedCount: Summary?.SpanNums,
      truncated: Trace.SpanList.length > maxSpans,
      spans: Trace.SpanList.slice(0, maxSpans).map(span => project(span, errors)) };
  }
}
