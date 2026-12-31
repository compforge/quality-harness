"""HTTP interaction conformance across node facts, display, measurements and diagnosis."""

import json
from pathlib import Path

import pytest

from trace_harness import TraceContributions, TraceHarness
from trace_harness.kinds import genai
from trace_harness.model.span import NormSpan

CASES = json.loads(
    (Path(__file__).parents[4] / "conformance/trace/cases/http-interactions.json").read_text()
)


@pytest.mark.parametrize("case", CASES, ids=lambda case: case["name"])
async def test_http_interaction(case):
    harness = TraceHarness(TraceContributions(specs=tuple(genai.specs())))
    attrs = {"url.template": "/events/{id}", **case["attrs"]}
    span = NormSpan("a", None, "GET", 0, 1000, "web", False, attrs, {})
    trace = harness.assemble({"a": span})
    analysis = await harness.analyze(trace)
    node = trace.nodes[0]
    assert (node.kind, node.name) == ("http", "GET")
    assert node.facts.get("content_type") == case["content_type"]
    assert node.facts.get("interaction") == case["interaction"]
    assert [source.kind for source in analysis.measurements.sources] == [case["display"]]
    assert (
        any(f.source == "http_slow_request" for group in analysis.findings.values() for f in group)
        == case["slow"]
    )
    view = harness.build_view(analysis, {"scope": "trace"})
    assert view["rows"]["items"][0]["kind"] == case["display"]


async def test_stream_has_only_observed_timings():
    harness = TraceHarness(TraceContributions(specs=tuple(genai.specs())))
    attrs = {
        "server.address": "example.org",
        "http.response.header.content-type": "text/event-stream",
        "http.response.time_to_headers_ms": "0",
        "http.response.time_to_first_event_ms": "21.5",
    }
    span = NormSpan("a", None, "GET", 0, 500, "web", False, attrs, {})
    trace = harness.assemble({"a": span})
    facts = trace.nodes[0].facts
    assert facts["time_to_headers_ms"] == 0
    assert facts["time_to_first_event_ms"] == 21.5
    assert trace.nodes[0].kind == "http"
