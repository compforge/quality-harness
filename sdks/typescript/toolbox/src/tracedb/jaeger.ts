import { ToolboxError } from "../errors";
import { searchAfterPages } from "../search/opensearch/search-after";
import type { SearchEngine, SearchQuery } from "../search/opensearch/types";
import { checkSearch, checkTrace, invalid, type SpanPage, type SpanSearch, type TraceDBReader,
  type TraceRequest, type TraceSnapshot } from "./model";

/** Jaeger ES schema. The host lends the client and selects the index scope. */
export class JaegerReader implements TraceDBReader {
  constructor(private readonly search: SearchEngine, private readonly index: string) {
    if (!index.trim()) throw new ToolboxError("Expected a Jaeger index expression", { kind: "invalid_argument" });
  }

  async *#documents(query: SearchQuery, limit: number, signal?: AbortSignal, source?: readonly string[]) {
    const pages = searchAfterPages(this.search, this.index, {
      query, signal, source, pageSize: Math.min(500, limit + 1),
      sort: [{ startTimeMillis: "asc" }, { traceID: "asc" }, { spanID: "asc" }],
    });
    for await (const page of pages) {
      for (const hit of page) {
        const doc = hit._source as Record<string, unknown>;
        if (typeof doc?.traceID !== "string" || !doc.traceID || typeof doc.spanID !== "string" || !doc.spanID) {
          invalid("Missing Jaeger trace or span ID");
        }
        yield { doc, traceId: doc.traceID, spanId: doc.spanID };
      }
    }
  }

  async listSpans(query: SpanSearch, signal?: AbortSignal): Promise<SpanPage> {
    checkSearch(query);
    const filter = [
      { range: { startTimeMillis: { gte: query.start * 1000, lt: query.end * 1000 } } },
      ...Object.entries(query.tags ?? {}).map(([key, value]) => ({
        nested: { path: "tags", query: { bool: { filter: [{ term: { "tags.key": key } }, { term: { "tags.value": value } }] } } },
      })),
    ];
    const result: SpanPage = { matches: [], truncated: false };
    const fields = ["traceID", "spanID", "startTimeMillis"];
    for await (const { doc, traceId, spanId } of this.#documents({ bool: { filter } }, query.limit, signal, fields)) {
      if (result.matches.length === query.limit) { result.truncated = true; break; }
      if (typeof doc.startTimeMillis !== "number") invalid("Missing Jaeger start time");
      result.matches.push({ traceId, spanId, startMs: doc.startTimeMillis });
    }
    return result;
  }

  async getTrace(request: TraceRequest, signal?: AbortSignal): Promise<TraceSnapshot> {
    checkTrace(request);
    const { traceId, maxSpans } = request;
    const spans: Record<string, unknown>[] = [];
    for await (const hit of this.#documents({ term: { traceID: traceId } }, maxSpans, signal)) {
      if (hit.traceId !== traceId) invalid("Jaeger trace ID mismatch");
      if (spans.length === maxSpans) return { kind: "jaeger", traceId, spans, truncated: true };
      spans.push(hit.doc);
    }
    return { kind: "jaeger", traceId, spans, truncated: false };
  }
}
