import { ToolboxError } from "../errors";
import { searchAfterPages } from "../search/opensearch/search-after";
import type { SearchEngine, SearchQuery } from "../search/opensearch/types";
import { checkSearch, checkTrace, invalid, type SpanPage, type SpanSearch, type TraceDBReader,
  type TraceRequest, type TraceSnapshot } from "./model";

export interface JaegerSpanSelection {
  traceId: string;
  spanId?: string;
}

function traceQuery({ traceId, spanId }: JaegerSpanSelection): SearchQuery {
  if (!traceId.trim() || (spanId !== undefined && !spanId.trim())) {
    throw new ToolboxError("Expected a trace ID and optional non-empty span ID", { kind: "invalid_argument" });
  }
  const trace = { term: { traceID: traceId } };
  return spanId === undefined ? trace : { bool: { filter: [trace, { term: { spanID: spanId } }] } };
}

/** Jaeger ES schema. The host lends the client and selects the index scope. */
export class JaegerReader implements TraceDBReader {
  constructor(private readonly search: SearchEngine, private readonly index: string) {
    if (!index.trim()) throw new ToolboxError("Expected a Jaeger index expression", { kind: "invalid_argument" });
  }

  async *#pages(query: SearchQuery, pageSize: number, signal?: AbortSignal, source?: readonly string[]) {
    if (!Number.isSafeInteger(pageSize) || pageSize <= 0) {
      throw new ToolboxError("Expected a positive Jaeger page size", { kind: "invalid_argument" });
    }
    for await (const hits of searchAfterPages(this.search, this.index, {
      query, signal, source, pageSize,
      sort: [{ startTimeMillis: "asc" }, { traceID: "asc" }, { spanID: "asc" }],
    })) {
      yield hits.map(hit => {
        const doc = hit._source as Record<string, unknown>;
        if (typeof doc?.traceID !== "string" || !doc.traceID || typeof doc.spanID !== "string" || !doc.spanID) {
          invalid("Missing Jaeger trace or span ID");
        }
        return doc as Record<string, unknown> & { traceID: string; spanID: string };
      });
    }
  }

  async countSpans(selection: JaegerSpanSelection, signal?: AbortSignal): Promise<number> {
    signal?.throwIfAborted();
    return this.search.count(this.index, traceQuery(selection), signal);
  }

  /**
   * @spec Count and streaming use the same selection. Each yielded page is a validated live observation.
   * @why A consumer can persist each page before requesting the next, even if a later request fails.
   * @link docs/toolbox/database.md
   */
  async *spanPages({ traceId, spanId, pageSize }: JaegerSpanSelection & { pageSize: number },
    signal?: AbortSignal): AsyncGenerator<Record<string, unknown>[]> {
    const query = traceQuery({ traceId, spanId });
    for await (const page of this.#pages(query, pageSize, signal)) {
      for (const doc of page) {
        if (doc.traceID !== traceId || (spanId !== undefined && doc.spanID !== spanId)) {
          invalid("Jaeger trace or span ID mismatch");
        }
      }
      yield page;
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
    const pageSize = Math.min(500, query.limit + 1);
    for await (const page of this.#pages({ bool: { filter } }, pageSize, signal, fields)) {
      for (const doc of page) {
        if (result.matches.length === query.limit) return { ...result, truncated: true };
        if (typeof doc.startTimeMillis !== "number") invalid("Missing Jaeger start time");
        result.matches.push({ traceId: doc.traceID, spanId: doc.spanID, startMs: doc.startTimeMillis });
      }
    }
    return result;
  }

  async getTrace(request: TraceRequest, signal?: AbortSignal): Promise<TraceSnapshot> {
    checkTrace(request);
    const { traceId, maxSpans } = request;
    const spans: Record<string, unknown>[] = [];
    for await (const page of this.spanPages({ traceId, pageSize: Math.min(500, maxSpans + 1) }, signal)) {
      for (const doc of page) {
        if (spans.length === maxSpans) return { kind: "jaeger", traceId, spans, truncated: true };
        spans.push(doc);
      }
    }
    return { kind: "jaeger", traceId, spans, truncated: false };
  }
}
