import { expect, test } from "bun:test";
import { APMPLUSSERVERClient } from "@volcengine/apmplusserver";
import { APMPlusReader } from "../src/tracedb/apmplus";
import { JaegerReader } from "../src/tracedb/jaeger";
import type { SearchEngine } from "../src/search/opensearch/types";

const request = { traceId: "trace", maxSpans: 1 };
const window = { start: 2, end: 5, tags: { "test.id": "demo" }, limit: 100 };

function sdk(result: unknown, status = 200, timeoutMs = 5000) {
  const requests: Array<{ url: string; body: unknown; timeout?: number; signal?: AbortSignal }> = [];
  const client = new APMPLUSSERVERClient({
    region: "cn-beijing", host: "apmplus-server.cn-beijing.volcengineapi.com",
    accessKeyId: "fixture", secretAccessKey: "fixture", autoRetry: false,
    requestHandler: {
      async request<T>({ url, data, timeout, signal }: { url: string; data?: unknown; timeout?: number; signal?: AbortSignal }) {
        requests.push({ url, body: data, timeout, signal });
        const payload = typeof result === "function" ? await result(requests.length, signal) : result;
        return { status, statusText: "fixture", headers: {}, data: { Result: payload } as T };
      },
    },
  });
  return { requests, reader: new APMPlusReader(client, { timeoutMs, projectName: "demo" }) };
}

test("SDK uses the supplied region and time hint and projects only allowed fields", async () => {
  const raw = { SpanId: "s", StartTimeMicrosecond: 2000123, DurationMicroseconds: 200,
    ErrorInfoList: [{ ErrorMessage: "private" }], EventList: [{ Tags: "private" }], GenAIInput: "private" };
  const { reader, requests } = sdk({ Trace: { TraceId: "trace", SpanList: [raw, { ...raw, SpanId: "x" }] },
    Summary: { SpanNums: 2 } });
  const snapshot = await reader.getTrace({ ...request, suggestTime: 2 });
  expect(requests[0].url).toContain("apmplus-server.cn-beijing.volcengineapi.com/?Action=GetTraceDetail");
  expect(requests[0].body).toEqual({ TraceId: "trace", SuggestTime: 2 });
  expect(requests[0].timeout).toBe(5000);
  expect(snapshot).toMatchObject({ kind: "apmplus", reportedCount: 2, truncated: true });
  expect(snapshot.spans).toHaveLength(1);
  expect(snapshot.spans[0]).toMatchObject({ error: true });
  expect(JSON.stringify(snapshot)).not.toContain("private");
});

test("ListSpan propagates filters and offsets, limits discovery and does not return tag bodies", async () => {
  const { reader, requests } = sdk((n: number) => ({ SpanList: Array.from({ length: n === 1 ? 100 : 1 },
    (_, i) => ({ TraceId: "t", SpanId: String(i + n * 100), StartTimeMillisecond: 2500, Tags: { secret: "private" } })) }));
  const page = await reader.listSpans(window);
  expect(requests[0].body).toMatchObject({ TagFilters: [{ Key: "test.id", Values: ["demo"] }],
    ProjectName: "demo", StartTime: 2, EndTime: 5, Offset: 0, Limit: 100 });
  expect(requests[1].body).toMatchObject({ Offset: 100, Limit: 1 });
  expect(page.matches).toHaveLength(100);
  expect(page.truncated).toBe(true);
  expect(JSON.stringify(page)).not.toContain("private");
});

test("missing, denied, malformed and canceled reads are distinct", async () => {
  expect((await sdk({ Msg: "No data was found in the query" }).reader.getTrace(request)).spans).toEqual([]);
  await expect(sdk({ Trace: { TraceId: "other", SpanList: [] } }).reader.getTrace(request))
    .rejects.toMatchObject({ kind: "invalid_response" });
  await expect(sdk({}, 403).reader.getTrace(request)).rejects.toMatchObject({ kind: "permission_denied" });
  const controller = new AbortController();
  const { reader, requests } = sdk(() => { controller.abort(new Error("stop")); return {}; });
  await expect(reader.getTrace(request, controller.signal)).rejects.toThrow("stop");
  expect(requests[0].signal?.aborted).toBe(true);
  await expect(reader.listSpans({ ...window, end: 1 })).rejects.toMatchObject({ kind: "invalid_argument" });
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

test("SDK timeout stops a stalled read even when a handler ignores cancellation", async () => {
  const { reader, requests } = sdk(() => new Promise(() => {}), 200, 30);
  await expect(reader.getTrace(request)).rejects.toMatchObject({ kind: "timeout" });
  expect(requests[0].signal?.aborted).toBe(true);
});
