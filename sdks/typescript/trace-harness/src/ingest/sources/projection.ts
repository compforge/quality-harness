import type { SpanQuery } from "./base";
import type { NormSpan } from "../../model/span";
import { cloneSpan } from "../../loading/store";

export function matches(span: NormSpan, query: SpanQuery): boolean {
  return (!query.error_only || span.has_error) && (!query.service || span.service === query.service)
    && (query.since_ms === undefined || span.start_ms >= query.since_ms)
    && (query.until_ms === undefined || span.start_ms < query.until_ms)
    && (!query.operation_names || query.operation_names.includes(span.name))
    && Object.entries(query.attr_eq ?? {}).every(([key, value]) => Object.hasOwn(span.attrs, key) && String(span.attrs[key]) === value);
}

export function projectSpan(span: NormSpan, fields: readonly string[] | null): NormSpan {
  const projected = cloneSpan(span);
  if (fields !== null) {
    for (const name of Object.keys(projected.attrs)) if (!fields.includes(name)) delete projected.attrs[name];
    if (Array.isArray(projected.raw.tags)) projected.raw.tags = Object.entries(projected.attrs).map(([key, value]) => ({ key, value }));
  }
  projected.loaded_fields = fields;
  return projected;
}
