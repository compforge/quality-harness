import { expect, test } from "bun:test";
import { strFromU8 } from "fflate";
import type { APMPlusSpan, TraceSnapshot } from "@compforge/harness-toolbox/tracedb";
import { TraceDBSource, TraceHarness, render } from "../src";
import { archiveEntries } from "./archive-fixture";

const root = { SpanId: "root", OperationName: "root", ServiceName: "gateway", ServiceType: "http",
  StartTimeMicrosecond: 2000123, DurationMicroseconds: 1550, Status: 200, error: false };
const child = { SpanId: "client", ParentSpanId: "root", OperationName: "call", ServiceName: "worker",
  CallServiceType: "http", StartTimeMillisecond: 2001, DurationMicroseconds: 375, Status: 400, error: false };
function snapshot(spans: APMPlusSpan[]): TraceSnapshot {
  return { kind: "apmplus", traceId: "t", spans, reportedCount: spans.length, truncated: false };
}

test("a serialized APMPlus observation supports offline selection, independent projections and HTML", async () => {
  const saved = JSON.parse(JSON.stringify(snapshot([root, child])));
  const source = new TraceDBSource(saved);
  saved.spans[0].Status = 500;
  expect(source.coverage.status).toBe("unknown");
  expect(await Array.fromAsync(source.select({ service: "gateway", error_only: true }))).toEqual([]);
  expect(await Array.fromAsync(source.select({ error_only: true }))).toEqual(["t"]);
  const span = (await source.fetch("t", [])).get("root")!;
  expect(span.start_ms).toBe(2000.123);
  expect(span.dur_ms).toBe(1.55);
  expect(span.attrs).toEqual({});
  const ref = { trace_id: "t", span_id: "root", index: span.storage_index, document_id: span.storage_id };
  expect((await source.read([ref], null)).get("root")?.attrs["http.response.status_code"]).toBe(200);
  expect((await source.read([{ ...ref, index: "stale" }], null)).size).toBe(0);
  const h = new TraceHarness({ specs: [{ kind: "span", matches: () => true }] });
  await using session = h.open(source);
  await using lease = await session.tree(await session.select(), "t");
  const analysis = await session.analyze(lease.analysis, { diagnosis: false, metrics: [] });
  await session.prepareView(analysis, { full: true });
  expect(analysis.trace.spans.get("client")?.has_error).toBe(true);
  expect(analysis.trace.nodes.find(n => n.node_id === "client")?.parent_node_id).toBe("root");
  const html = render(h.buildView(analysis, { scope: "trace" }), { format: "html" });
  const index = JSON.parse(strFromU8(archiveEntries(html)["index.json"]!));
  expect(Object.keys(index.spans).sort()).toEqual(["client", "root"]);
});

test("coverage reflects missing parents, provider counts, truncation and empty reads", async () => {
  expect(new TraceDBSource(snapshot([child])).coverage).toMatchObject({ status: "partial", missingParents: ["root"] });
  expect(new TraceDBSource({ ...snapshot([root]), truncated: true }).coverage.status).toBe("partial");
  expect(new TraceDBSource({ kind: "apmplus", traceId: "t", spans: [root], reportedCount: 2, truncated: false })
    .coverage.status).toBe("partial");
  const empty = new TraceDBSource(snapshot([]));
  expect(empty.coverage.status).toBe("empty");
  expect(await Array.fromAsync(empty.select({}))).toEqual([]);
  expect(() => new TraceDBSource(snapshot([root, root]))).toThrow("Duplicate");
  expect(() => new TraceDBSource(snapshot([{ ...root, ParentSpanId: "client" }, child]))).toThrow("Cycle");
  await empty.close();
  await expect(empty.fetch("t", [])).rejects.toThrow("closed");
});

test("Jaeger snapshots reuse normalization and preserve frozen attributes", async () => {
  const doc = { traceID: "t", spanID: "id", tags: [{ key: "error", value: true }],
    operationName: "call", startTime: 3000, duration: 500 };
  const source = new TraceDBSource({ kind: "jaeger", traceId: "t", spans: [doc], truncated: false });
  doc.tags[0].value = false;
  expect(source.coverage.status).toBe("complete");
  const observed = (await source.fetch("t", ["error"])).get("id")!;
  expect(observed.has_error).toBe(true);
  expect(observed.attrs.error).toBe(true);
  expect(observed.dur_ms).toBe(0.5);
});

test("projected metadata labels a node without changing the source operation or treating result flags as HTTP codes", async () => {
  const source = new TraceDBSource(snapshot([
    { ...root, Status: 0 },
    { ...child, Status: 1, Attributes: { "rpc.method": "Submit", "http.response.status_code": "409", "error.type": "conflict" } },
    { ...child, SpanId: "invalid", Status: 1, Attributes: { "http.response.status_code": "1" } },
    { ...child, SpanId: "unmarked", Status: 0, Attributes: { "http.response.status_code": 503 } },
  ]));
  const h = new TraceHarness({ structureFields: ["rpc.method", "error.type", "http.response.status_code", "apmplus.status"],
    specs: [{ kind: "call", matches: () => true, name: span => String(span.attr("rpc.method") ?? span.name) }] });
  await using session = h.open(source);
  await using lease = await session.tree(await session.select(), "t");
  const trace = lease.analysis.trace;
  expect(trace.spans.get("client")?.name).toBe("call");
  expect(trace.spans.get("client")?.attrs).toMatchObject({ "apmplus.status": 1, "http.response.status_code": 409 });
  expect(trace.nodes.find(n => n.node_id === "client")).toMatchObject({ name: "Submit", error_text: "conflict" });
  for (const id of ["root", "invalid"]) expect(trace.spans.get(id)?.attr("http.response.status_code")).toBeUndefined();
  expect(trace.spans.get("invalid")?.has_error).toBe(true);
  expect(trace.spans.get("unmarked")?.has_error).toBe(true);
  const analysis = await session.analyze(lease.analysis, { diagnosis: false, metrics: [] });
  await session.prepareView(analysis, { full: true });
  const rows = h.buildView(analysis, { scope: "trace" }).rows.items;
  expect(rows).toContainEqual(expect.objectContaining({ node_id: "unmarked", error: "HTTP 503" }));
  expect(trace.error_text("unmarked")).toBe("");
  expect(trace.error_text("invalid")).toBe("");
});
