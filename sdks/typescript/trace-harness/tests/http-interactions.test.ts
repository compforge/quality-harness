import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { traceTrees } from "./archive-fixture";
import { genAiSpecs, NormSpan, TraceDBSource, TraceHarness, render } from "../src";

const cases: Array<{
  name: string; attrs: Record<string, unknown>; content_type: string | null;
  interaction: string | null; display: string; slow: boolean;
}> = JSON.parse(readFileSync(new URL("../../../../conformance/trace/cases/http-interactions.json", import.meta.url), "utf8"));

for (const item of cases) {
  test("HTTP interaction: " + item.name, async () => {
    const h = new TraceHarness({ specs: genAiSpecs() });
    const span = new NormSpan("a", undefined, "GET", 0, 1000, "web", false,
      { "url.template": "/events/{id}", ...item.attrs }, {});
    const trace = h.assemble(new Map([["a", span]]));
    const analysis = await h.analyze(trace);
    const node = trace.nodes[0]!;
    expect(node.kind).toBe("http");
    expect(node.name).toBe("GET");
    expect(node.facts.content_type ?? null).toBe(item.content_type);
    expect(node.facts.interaction ?? null).toBe(item.interaction);
    expect(analysis.measurements.sources.map(source => source.kind)).toEqual([item.display]);
    expect(Object.values(analysis.findings).flat().some(f => f.source === "http_slow_request")).toBe(item.slow);
    const view = h.buildView(analysis, { scope: "trace" });
    if (view.scope !== "trace") throw new Error("expected trace view");
    expect(view.rows.items[0]!.kind).toBe(item.display);
  });
}

test("APMPlus keeps a stream visible under its model even without diagnosis or a route", async () => {
  const h = new TraceHarness({ specs: genAiSpecs() });
  const base = { StartTimeMicrosecond: 1000, DurationMicroseconds: 500000, error: false };
  const source = new TraceDBSource({ traceId: "t", kind: "apmplus", truncated: false, spans: [
    { ...base, SpanId: "m", OperationName: "chat", Attributes: { "gen_ai.operation.name": "chat" } },
    { ...base, SpanId: "s", ParentSpanId: "m", OperationName: "GET",
      Attributes: { "server.address": "example.org", "http.response.header.content-type": "text/event-stream",
        "http.response.time_to_headers_ms": "0", "http.response.time_to_first_event_ms": "21.5" } },
  ] });
  await using session = h.open(source);
  await using lease = await session.tree(await session.select(), "t");
  const a = await session.analyze(lease.analysis, { diagnosis: false, metrics: [] });
  await session.prepareView(a);
  const view = h.buildView(a, { scope: "trace" });
  if (view.scope !== "trace") throw new Error("expected trace view");
  expect(view.rows.items.map(row => row.kind)).toEqual(["model-call", "sse"]);
  const tree = traceTrees(render(view, { format: "html" }));
  expect(tree.default.roots[0].children[0]).toMatchObject({
    kind: "sse", name: "GET", facts: { time_to_headers_ms: 0, time_to_first_event_ms: 21.5 },
  });
});
