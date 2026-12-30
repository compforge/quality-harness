import type { TraceSnapshot } from "@compforge/harness-toolbox/tracedb";
import type { EvidenceRef } from "../../loading/model";
import { keyHash } from "../../loading/store";
import type { NormSpan } from "../../model/span";
import { normalizeAPMPlusSpan } from "../apmplus";
import { normalizeJaegerSpan } from "../jaeger";
import type { Source, SpanQuery } from "./base";
import { matches, projectSpan } from "./projection";

export interface TraceCoverage {
  status: "complete" | "unknown" | "partial" | "empty";
  observed: number;
  reported?: number;
  truncated: boolean;
  missingParents: string[];
}

function checkParents(spans: Map<string, NormSpan>): string[] {
  const checked = new Set<string>();
  const missing = new Set<string>();
  for (const id of spans.keys()) {
    let current: string | undefined = id;
    const path = new Set<string>();
    while (current && !checked.has(current)) {
      if (path.has(current)) throw new Error("Cycle in TraceDB span parents");
      const span = spans.get(current);
      if (!span) { missing.add(current); break; }
      path.add(current);
      current = span.parent_span_id;
    }
    for (const member of path) checked.add(member);
  }
  return [...missing];
}

/** @spec All projections read the same physical spans, including after offline replay.
 * @why A fresh remote query may observe new spans or a different sampling window.
 * @link spec/trace-loading.md
 */
export class TraceDBSource implements Source {
  readonly namespace: string;
  readonly traceId: string;
  readonly coverage: TraceCoverage;
  readonly #spans = new Map<string, NormSpan>();
  #closed = false;

  constructor(snapshot: TraceSnapshot) {
    if (!snapshot.traceId || !["jaeger", "apmplus"].includes(snapshot.kind) || typeof snapshot.truncated !== "boolean") {
      throw new Error("Invalid TraceDB snapshot");
    }
    this.traceId = snapshot.traceId;
    this.namespace = "tracedb:" + keyHash(JSON.stringify(snapshot));
    const add = (span: NormSpan) => {
      if (this.#spans.has(span.span_id)) throw new Error("Duplicate TraceDB span ID");
      span.storage_index = this.namespace;
      span.storage_id = span.span_id;
      this.#spans.set(span.span_id, span);
    };
    if (snapshot.kind === "jaeger") {
      for (const doc of snapshot.spans) {
        const span = normalizeJaegerSpan(structuredClone(doc));
        if (!span || doc.traceID !== this.traceId || typeof doc.spanID !== "string" ||
            !Number.isFinite(doc.startTime) || !Number.isFinite(doc.duration) || span.dur_ms < 0) {
          throw new Error("Invalid Jaeger snapshot identity or timing");
        }
        add(span);
      }
    } else {
      for (const span of snapshot.spans) add(normalizeAPMPlusSpan(span));
    }
    const observed = this.#spans.size;
    const missingParents = checkParents(this.#spans);
    const reported = snapshot.kind === "apmplus" ? snapshot.reportedCount : undefined;
    const partial = snapshot.truncated || missingParents.length > 0 || (reported !== undefined && reported !== observed);
    this.coverage = { observed, reported, missingParents, truncated: snapshot.truncated,
      status: partial ? "partial" : !observed ? "empty" : snapshot.kind === "apmplus" ? "unknown" : "complete" };
  }

  #check(signal?: AbortSignal): void {
    signal?.throwIfAborted();
    if (this.#closed) throw new Error("TraceDB source is closed");
  }

  async *select(query: SpanQuery, signal?: AbortSignal): AsyncIterable<string> {
    this.#check(signal);
    if (query.trace_ids && !query.trace_ids.includes(this.traceId)) return;
    for (const span of this.#spans.values()) {
      if (matches(span, query)) { yield this.traceId; return; }
    }
  }

  async fetch(traceId: string, fields: readonly string[], signal?: AbortSignal): Promise<Map<string, NormSpan>> {
    this.#check(signal);
    const result = new Map<string, NormSpan>();
    if (traceId === this.traceId) {
      for (const [id, span] of this.#spans) result.set(id, projectSpan(span, fields));
    }
    return result;
  }

  async read(refs: readonly EvidenceRef[], fields: readonly string[] | null, signal?: AbortSignal): Promise<Map<string, NormSpan>> {
    this.#check(signal);
    const result = new Map<string, NormSpan>();
    for (const ref of refs) {
      const span = this.#spans.get(ref.span_id);
      if (span && ref.trace_id === this.traceId && (!ref.index || ref.index === this.namespace) &&
          (!ref.document_id || ref.document_id === span.storage_id)) result.set(ref.span_id, projectSpan(span, fields));
    }
    return result;
  }

  async close(): Promise<void> { this.#closed = true; this.#spans.clear(); }
}
