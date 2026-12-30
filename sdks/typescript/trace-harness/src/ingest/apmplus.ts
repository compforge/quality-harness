import type { APMPlusSpan } from "@compforge/harness-toolbox/tracedb";
import { NormSpan } from "../model/span";

/** HTTP Status is a response code. Other components report 0/1 success/failure. */
export function normalizeAPMPlusSpan(span: APMPlusSpan): NormSpan {
  const start = span.StartTimeMicrosecond === undefined ? span.StartTimeMillisecond : span.StartTimeMicrosecond / 1000;
  if (!span.SpanId || start === undefined || !Number.isFinite(start) ||
      !Number.isFinite(span.DurationMicroseconds) || span.DurationMicroseconds < 0) {
    throw new Error("Invalid APMPlus span identity or timing");
  }
  const http = [span.ServiceType, span.CallServiceType].some(type => type?.toLowerCase() === "http");
  const status = span.Status;
  const failed = span.error || (http ? status !== undefined && status >= 400 : status === 1);
  const attrs = Object.fromEntries(Object.entries({
    "span.kind": span.SpanType,
    "apmplus.status": status,
    "http.response.status_code": http ? status : undefined,
    "apmplus.gen_ai.span_kind": span.GenAISpanKind,
    "gen_ai.usage.input_tokens": span.InputTokens,
    "gen_ai.usage.output_tokens": span.OutputTokens,
    "gen_ai.usage.total_tokens": span.TotalTokens,
  }).filter(([, value]) => value !== undefined));
  const parent = span.ParentSpanId;
  return new NormSpan(span.SpanId, parent && !/^0+$/.test(parent) ? parent : undefined,
    span.OperationName ?? "?", start, span.DurationMicroseconds / 1000,
    span.ServiceName, failed, attrs, {});
}
