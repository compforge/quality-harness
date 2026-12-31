import { expect, test } from "bun:test";
import { APMPlusReader, type TLSSearchClient } from "../src/tracedb/apmplus";
import { JaegerReader } from "../src/tracedb/jaeger";
import type { SearchEngine } from "../src/search/opensearch/types";

const request = { traceId: "trace", maxSpans: 1 };
const window = { start: 2, end: 5, tags: { "test.id": "demo" }, limit: 100 };

const span = { trace_id: "trace", span_id: "s", parent_span_id: "0000000000000000",
  start_time: "2000123000", duration: "74000", service: "demo", operation_name: "model",
  status: "1", attributes: JSON.stringify({ "test.id": "demo", "gen_ai.usage.input_tokens": "23",
    "gen_ai.usage.output_tokens": 4, "gen_ai.input.messages": "private", "http.request.header.authorization": "private",
    "http.response.header.content-type": ["Text/Event-Stream; private=secret"],
    "url.template": "/feeds/{id}?token=private", "http.route": "/feeds/:id", "url.full": "https://example.org/private",
    "http.response.status_code": "409", "rpc.method": "Submit", "gen_ai.agent.name": "example", "error.type": "conflict" }), events: "private" };
const last = { ResultStatus: "complete", ListOver: true, Logs: [span] };

function sdk(search: TLSSearchClient["SearchLogs"], timeoutMs = 5000) {
  const requests: Parameters<TLSSearchClient["SearchLogs"]>[] = [];
  const reader = new APMPlusReader({
    SearchLogs(...args) { requests.push(args); return search(...args); },
  }, { timeoutMs, topicId: "example" });
  return { requests, reader };
}

// @case id=tls_trace_projection,desc=`Nanosecond TLS records contain model bodies`,expect=`Only timing and allowed metadata survive`
test("TLS scopes trace retrieval to the topic, time hint and exact ID", async () => {
  const { reader, requests } = sdk(async () => ({ ...last, Logs: [
    { trace_id: "other" }, { ...span, start_time: "1700000000000001999" }, { ...span, span_id: "x" },
  ] }));
  const snapshot = await reader.getTrace({ ...request, suggestTime: 1700000000 });
  expect(requests[0][0]).toEqual({ TopicId: "example", StartTime: 1699996400000, EndTime: 1700003600000,
    Query: 'trace_id:"trace"', Limit: 2, HighLight: false, Sort: "asc" });
  expect(requests[0][1].timeout).toBe(5000);
  expect(snapshot).toMatchObject({ kind: "apmplus", truncated: true });
  expect(snapshot.spans).toHaveLength(1);
  expect(snapshot.spans[0]).toMatchObject({ SpanId: "s", ServiceName: "demo", OperationName: "model",
    StartTimeMicrosecond: 1700000000000001, DurationMicroseconds: 74, InputTokens: 23, OutputTokens: 4, error: true });
  expect(snapshot.spans[0]).toMatchObject({ Attributes: {
    "http.response.header.content-type": "text/event-stream", "url.template": "/feeds/{id}", "http.route": "/feeds/:id",
    "http.response.status_code": "409", "rpc.method": "Submit", "gen_ai.agent.name": "example", "error.type": "conflict",
  } });
  expect(JSON.stringify(snapshot)).not.toContain("private");
});

test("TLS discovery follows short pages and checks exact tags and the span window after export", async () => {
  const attrs = { "test.id": "demo", tenant: "42" };
  const hit = { ...span, attributes: attrs };
  const { reader, requests } = sdk(async ({ Context }) => Context ? { ...last, Logs: [hit] } :
    { ListOver: false, Context: "next", Logs: [span, { ...hit, attributes: { ...attrs, tenant: "420" } },
      { ...hit, start_time: "5000000000" }] });
  const page = await reader.listSpans({ ...window, tags: attrs, limit: 1 });
  expect(requests[0][0]).toMatchObject({ Query: 'attributes.test.id:"demo" AND attributes.tenant:"42"',
    TopicId: "example", StartTime: 2000, EndTime: 3605000, Limit: 2 });
  expect(requests[1][0]).toEqual({ ...requests[0][0], Context: "next" });
  expect(page).toEqual({ matches: [{ traceId: "trace", spanId: "s", startMs: 2000.123 }], truncated: false });
});

test("TLS detects extra hits and incomplete results independently of page hit counts", async () => {
  const { reader, requests } = sdk(async ({ Context }) => Context ? last :
    { ...last, HitCount: 1, ListOver: false, Context: "next" });
  expect((await reader.listSpans({ ...window, limit: 1 })).truncated).toBe(true);
  expect(requests).toHaveLength(2);
  const partial = sdk(async () => ({ ...last, ResultStatus: "incomplete" }));
  expect((await partial.reader.getTrace(request)).truncated).toBe(true);
  const empty = sdk(async () => ({ ...last, Logs: [] }));
  expect(await empty.reader.getTrace(request)).toMatchObject({ spans: [], truncated: false });
  const { StartTime, EndTime } = empty.requests[0][0];
  expect(EndTime - StartTime).toBe(86400000);
});

test("TLS rejects malformed pages, unsafe queries, and distinguishes auth errors and cancellation", async () => {
  for (const page of [{}, { ...last, ListOver: false, Context: "stalled", Logs: [] },
    { ...last, Logs: [{ ...span, parent_span_id: 42 }] },
    { ...last, Logs: [{ ...span, duration: "-1" }] }, { ...last, Logs: [{ ...span, attributes: "{" }] }]) {
    await expect(sdk(async () => page).reader.getTrace(request)).rejects.toMatchObject({ kind: "invalid_response" });
  }
  await expect(sdk(async () => { throw { response: { status: 403 } }; }).reader.getTrace(request))
    .rejects.toMatchObject({ kind: "permission_denied" });
  const controller = new AbortController();
  const { reader, requests } = sdk(async () => { controller.abort(new Error("stop")); return last; });
  await expect(reader.getTrace(request, controller.signal)).rejects.toThrow("stop");
  expect(requests[0][1].signal.aborted).toBe(true);
  await expect(reader.listSpans({ ...window, end: 1 })).rejects.toMatchObject({ kind: "invalid_argument" });
  await expect(reader.listSpans({ ...window, tags: { "x | x": "v" } })).rejects.toMatchObject({ kind: "invalid_argument" });
  await expect(reader.getTrace({ ...request, traceId: 'x" OR *' })).rejects.toMatchObject({ kind: "invalid_argument" });
  expect(requests).toHaveLength(1);
});

test("Jaeger translates nested tags and pages by the last sort tuple through an existing client", async () => {
  const queries: Record<string, unknown>[] = [];
  const search: SearchEngine = {
    count: async () => 0,
    async search(index, body) {
      expect(index).toBe("jaeger-span-*");
      queries.push(body);
      const first = body.search_after ? 500 : 0;
      return { hits: { hits: Array.from({ length: Math.min(501 - first, Number(body.size)) }, (_, i) => ({
        _source: { traceID: "trace", spanID: String(first + i), startTimeMillis: 2000 },
        sort: [2000, "trace", String(first + i)],
      })) } };
    },
  };
  const reader = new JaegerReader(search, "jaeger-span-*");
  const snapshot = await reader.getTrace({ ...request, maxSpans: 501 });
  expect(snapshot.spans).toHaveLength(501);
  expect(snapshot.truncated).toBe(false);
  expect(queries[1]).toMatchObject({ search_after: [2000, "trace", "499"], query: { term: { traceID: "trace" } } });
  const page = await reader.listSpans(window);
  expect(page.truncated).toBe(true);
  expect(page.matches[0]).toEqual({ traceId: "trace", spanId: "0", startMs: 2000 });
  expect(JSON.stringify(queries[2])).toContain('"tags.key":"test.id"');
  expect((await reader.getTrace(request)).truncated).toBe(true);
  await expect(reader.getTrace(request, AbortSignal.abort(new Error("stop")))).rejects.toThrow("stop");
});

function jaegerHit(spanID: string, traceID = "trace") {
  return { _source: { traceID, spanID, operationName: "request" }, sort: [123, traceID, spanID] };
}

test("Jaeger count and pages share an exact server-side trace and span selection", async () => {
  const selection = { traceId: "trace", spanId: "child" };
  const query = { bool: { filter: [{ term: { traceID: "trace" } }, { term: { spanID: "child" } }] } };
  const { signal } = new AbortController();
  const reader = new JaegerReader({
    async count(index, body, received) {
      expect([index, body]).toEqual(["spans", query]);
      expect(received).toBe(signal);
      return 1;
    },
    async search(index, body, received) {
      expect(index).toBe("spans");
      expect(body).toMatchObject({ query, size: 20 });
      expect(received).toBe(signal);
      return { hits: { hits: [jaegerHit("child")] } };
    },
  }, "spans");
  expect(await reader.countSpans(selection, signal)).toBe(1);
  const pages = reader.spanPages({ ...selection, pageSize: 20 }, signal);
  expect((await pages.next()).value).toEqual([jaegerHit("child")._source]);
  expect((await pages.next()).done).toBe(true);
});

// @case id=jaeger_export_partial,desc=`Later page fails`,expect=`Previously yielded evidence remains usable`
test("Jaeger streams on demand and rejects a whole page containing a foreign trace", async () => {
  const requests: Record<string, unknown>[] = [];
  const reader = new JaegerReader({
    async count() { throw new Error("no implicit count"); },
    async search(_index, body) {
      requests.push(body);
      return { hits: { hits: body.search_after
        ? [jaegerHit("c"), jaegerHit("d", "other")] : [jaegerHit("a"), jaegerHit("b")] } };
    },
  }, "spans");
  const pages = reader.spanPages({ traceId: "trace", pageSize: 2 });
  const first = await pages.next();
  expect(requests).toHaveLength(1);
  await expect(pages.next()).rejects.toMatchObject({ kind: "invalid_response" });
  expect(requests[1]).toMatchObject({ search_after: [123, "trace", "b"] });
  expect(first.value).toEqual([jaegerHit("a")._source, jaegerHit("b")._source]);
});

test("Jaeger rejects empty filters and stops between pages without another request", async () => {
  const controller = new AbortController();
  let reads = 0;
  const reader = new JaegerReader({
    async count() { throw new Error("unexpected count"); },
    async search() { reads++; return { hits: { hits: [jaegerHit("a")] } }; },
  }, "spans");
  const selection = { traceId: "trace", pageSize: 1 };
  await expect(reader.countSpans({ ...selection, spanId: " " })).rejects.toMatchObject({ kind: "invalid_argument" });
  await expect(reader.spanPages({ ...selection, pageSize: 0 }).next()).rejects.toMatchObject({ kind: "invalid_argument" });
  expect(reads).toBe(0);
  await expect(reader.spanPages({ ...selection, spanId: "b" }).next()).rejects.toMatchObject({ kind: "invalid_response" });
  const pages = reader.spanPages(selection, controller.signal);
  await pages.next();
  const reason = new Error("cancel export");
  controller.abort(reason);
  await expect(pages.next()).rejects.toBe(reason);
  await expect(reader.countSpans(selection, controller.signal)).rejects.toBe(reason);
  expect(reads).toBe(2);
});

test("TLS timeout stops a stalled read even when a handler ignores cancellation", async () => {
  const { reader, requests } = sdk(() => new Promise(() => {}), 30);
  await expect(reader.getTrace(request)).rejects.toMatchObject({ kind: "timeout" });
  expect(requests[0][1].signal.aborted).toBe(true);
});
