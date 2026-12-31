"""HTTP 请求身份、配对与普通请求资格，供建模和判读复用。"""

from __future__ import annotations

import json
import re
from collections import defaultdict
from dataclasses import dataclass
from urllib.parse import parse_qs, urlsplit

from trace_harness.model.context import TraceContext
from trace_harness.model.node import Node
from trace_harness.model.span import NormSpan

LLM_URL_MARKS = ("/chat/completions", "/embeddings", "/rerank")

_HTTP_NAME = re.compile(r"^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)(?:\s+(\S+))?$")


def _object(value) -> dict:
    for _ in range(3):
        if not isinstance(value, str):
            break
        try:
            value = json.loads(value)
        except ValueError:
            return {}
    return value if isinstance(value, dict) else {}


def http_endpoint(span: NormSpan) -> tuple[str, str, str] | None:
    if span.attr("asgi.event.type"):
        return None
    match = _HTTP_NAME.fullmatch(span.name)
    method = span.attr("http.request.method", "http.method")
    if method is None and match:
        method = match[1]
    if method is None:
        return None
    url = span.attr(
        "url.full",
        "http.url",
        "http.target",
        "url.path",
    )
    url = str(url or (match[2] if match else "") or "")
    try:
        parts = urlsplit(url)
    except ValueError:
        return None
    route = str(span.attr("url.template", "http.route") or parts.path)
    route = route.partition("?")[0].partition("#")[0]
    if not route and not span.attr("server.address", "net.peer.name") and not response_type(span):
        return None
    # Action 风格 RPC 的路径相同但 API 不同；普通分页等参数不参与 API 身份。
    action = parse_qs(parts.query).get("Action")
    if action:
        route += f"?Action={action[0]}"
    target = parts.netloc.rsplit("@", 1)[-1] or str(
        span.attr("server.address", "net.peer.name") or span.service or "?"
    )
    if not parts.netloc and (port := span.attr("server.port", "net.peer.port")) is not None:
        target = f"{target}:{port}"
    return str(method).upper(), target, route


def _header(span: NormSpan, side: str, name: str):
    key = f"http.{side}.header.{name}"
    value = span.attr(key, key.replace("-", "_"))
    if value is not None:
        return value
    headers = _object(span.attr(f"http.{side}.headers"))
    return next((v for k, v in headers.items() if str(k).lower() == name), None)


def response_type(span: NormSpan) -> str | None:
    value = _header(span, "response", "content-type")
    if isinstance(value, list) and len(value) == 1:
        value = value[0]
    if isinstance(value, str):
        media = value.partition(";")[0].strip().lower()
        if re.fullmatch(r"[a-z0-9!#$%&'*+.^_|~-]+/[a-z0-9!#$%&'*+.^_|~-]+", media):
            return media
    return None


def http_response_facts(span: NormSpan) -> dict[str, str]:
    media = response_type(span)
    if not media:
        return {}
    facts = {"content_type": media}
    if media in {
        "text/event-stream",
        "application/x-ndjson",
        "application/json-seq",
        "application/stream+json",
    }:
        facts["interaction"] = "server_streaming"
    elif media == "application/json" or media.endswith("+json"):
        facts["interaction"] = "unary"
    return facts


def _stream_requested(span: NormSpan) -> bool:
    accept = _header(span, "request", "accept")
    if any(
        item.partition(";")[0].strip().lower() == "text/event-stream"
        for value in (accept if isinstance(accept, list) else [accept])
        for item in str(value).split(",")
    ):
        return True
    return any(
        _object(span.attr(key)).get("stream") is True
        for key in ("http.request.body", "http.request.body.json")
    )


def _response_kind(facts: dict) -> str:
    if facts.get("interaction") != "server_streaming":
        return "http"
    return "sse" if facts.get("content_type") == "text/event-stream" else "stream"


def call_kind(node: Node) -> str:
    return _response_kind(node.facts) if node.kind == "http" else node.kind


HTTP_CALL_KINDS = {"http", "sse", "stream"}


@dataclass
class HttpRequest:
    span: NormSpan
    spans: tuple[NormSpan, ...]
    api: tuple[str, str, str]
    kind: str
    ordinary: bool

    @property
    def timing_span(self) -> NormSpan:
        # 单次告警检查完整观测；串行起止始终使用调用方 span，避免混用服务端时钟。
        return max(self.spans, key=lambda span: span.dur_ms)

    @property
    def duration_ms(self) -> float:
        # 有些客户端 span 只覆盖到响应头；服务端 span 存在时也检查完整处理耗时。
        return self.timing_span.dur_ms

    @property
    def start_ms(self) -> float:
        return self.span.start_ms

    @property
    def end_ms(self) -> float:
        return self.span.end_ms

    @property
    def label(self) -> str:
        method, target, route = self.api
        return f"{method} {target}{route}"


def http_requests(ctx: TraceContext) -> list[HttpRequest]:
    endpoints = {
        span.span_id: endpoint for span in ctx.spans.values() if (endpoint := http_endpoint(span))
    }
    peers: dict[str, list[NormSpan]] = defaultdict(list)
    paired: set[str] = set()
    children: dict[str, list[NormSpan]] = defaultdict(list)
    for span in ctx.spans.values():
        children[span.parent_span_id].append(span)
        parent = ctx.spans.get(span.parent_span_id)
        if (
            span.span_id in endpoints
            and parent is not None
            and parent.span_id in endpoints
            and span.attr("span.kind") == "server"
            and parent.attr("span.kind") == "client"
        ):
            peers[parent.span_id].append(span)
            paired.add(span.span_id)

    requests = []
    for sid, endpoint in endpoints.items():
        if sid in paired:
            continue
        span = ctx.spans[sid]
        spans = (span, *peers[sid])
        method, target, route = endpoint
        if peers[sid]:
            route = endpoints[peers[sid][0].span_id][2] or route
        evidence = [
            *spans,
            *(
                item
                for member in spans
                for item in children[member.span_id]
                if item.name in {"request-body", "response-body"}
            ),
        ]
        facts = {}
        for item in evidence:
            owner = ctx.tree().by_span.get(item.span_id)
            if owner and owner.kind == "http" and "content_type" in owner.facts:
                facts = owner.facts
            else:
                facts = http_response_facts(item)
            if facts:
                break
        kind = _response_kind(facts)
        streaming = kind != "http" or (
            "interaction" not in facts and any(_stream_requested(item) for item in evidence)
        )
        ordinary = not streaming
        ordinary = ordinary and not any(mark in route for mark in LLM_URL_MARKS)
        parent = span
        seen: set[str] = set()
        while ordinary and parent is not None and parent.span_id not in seen:
            seen.add(parent.span_id)
            if (owner := ctx.tree().by_span.get(parent.span_id)) and owner.kind == "model-call":
                ordinary = False
                break
            parent = ctx.spans.get(parent.parent_span_id)
        requests.append(HttpRequest(span, spans, (method, target, route), kind, ordinary))
    return requests
