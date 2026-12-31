import type { APMPlusSpan } from "@compforge/harness-toolbox/tracedb";
import { NormSpan } from "../model/span";

// APMPlus can report a 0/1 result even on HTTP spans. Only a real response code belongs in HTTP facts.
function responseCode(value: unknown): number | undefined {
  if (typeof value === "string" && /^[1-5]\d{2}$/.test(value)) return Number(value);
  return typeof value === "number" && Number.isInteger(value) && value >= 100 && value <= 599 ? value : undefined;
}

export function normalizeAPMPlusSpan(span: APMPlusSpan): NormSpan {
  const start = span.StartTimeMicrosecond === undefined ? span.StartTimeMillisecond : span.StartTimeMicrosecond / 1000;
  if (!span.SpanId || start === undefined || !Number.isFinite(start) ||
      !Number.isFinite(span.DurationMicroseconds) || span.DurationMicroseconds < 0) {
    throw new Error("Invalid APMPlus span identity or timing");
  }
  const http = [span.ServiceType, span.CallServiceType].some(type => type?.toLowerCase() === "http");
  const status = span.Status;
  const code = responseCode(span.Attributes?.["http.response.status_code"]) ?? (http ? responseCode(status) : undefined);
  const failed = span.error || status === 1 || (code !== undefined && code >= 400);
  const attrs = Object.fromEntries(Object.entries({
    ...span.Attributes,
    "span.kind": span.SpanType,
    "apmplus.status": status,
    "http.response.status_code": code,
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
