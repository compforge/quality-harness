/** Protocol facts shared by HTTP nodes, physical call measurements and detectors. */
import type { Node } from "../model/node";
import type { TraceContext } from "../model/context";
import type { NormSpan } from "../model/span";

const MODEL_URL_MARKS = ["/chat/completions", "/embeddings", "/rerank"];
const HTTP_NAME = /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)(?:\s+(\S+))?$/;
type Endpoint = [method: string, target: string, route: string];

function object(value: unknown): Record<string, unknown> {
  for (let i = 0; i < 3 && typeof value === "string"; i++) {
    try { value = JSON.parse(value); } catch { return {}; }
  }
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : {};
}

export function httpEndpoint(span: NormSpan): Endpoint | undefined {
  if (span.attr("asgi.event.type")) return undefined;
  const match = HTTP_NAME.exec(span.name);
  const method = span.attr("http.request.method", "http.method") ?? match?.[1];
  if (method === undefined) return undefined;
  const rawUrl = String(span.attr("url.full", "http.url", "http.target", "url.path") ?? match?.[2] ?? "");
  let path = "", query = "", authority = "";
  try {
    if (/^(?:[a-zA-Z][a-zA-Z0-9+.-]*:)?\/\//.test(rawUrl)) {
      const parsed = new URL(rawUrl.startsWith("//") ? `http:${rawUrl}` : rawUrl);
      // Preserve explicit ports, as the Python urlsplit implementation does.
      authority = rawUrl.replace(/^(?:[a-zA-Z][a-zA-Z0-9+.-]*:)?\/\//, "").split(/[/?#]/, 1)[0]!.split("@").at(-1)!;
      path = parsed.pathname;
      query = parsed.search;
    } else {
      const withoutFragment = rawUrl.split("#", 1)[0]!;
      const question = withoutFragment.indexOf("?");
      path = question < 0 ? withoutFragment : withoutFragment.slice(0, question);
      query = question < 0 ? "" : withoutFragment.slice(question);
    }
  } catch { return undefined; }
  let route = String(span.attr("url.template", "http.route") ?? path).split(/[?#]/, 1)[0]!;
  if (!route && !span.attr("server.address", "net.peer.name") && !responseType(span)) return undefined;
  const action = new URLSearchParams(query).get("Action");
  if (action) route += `?Action=${action}`;
  let target = authority || String(span.attr("server.address", "net.peer.name") ?? span.service ?? "?");
  const port = span.attr("server.port", "net.peer.port");
  if (!authority && port !== undefined) target += `:${port}`;
  return [String(method).toUpperCase(), target, route];
}

function header(span: NormSpan, side: "request" | "response", name: string): unknown {
  const key = `http.${side}.header.${name}`;
  const value = span.attr(key, key.replace("-", "_"));
  if (value !== undefined) return value;
  const headers = object(span.attr(`http.${side}.headers`));
  return Object.entries(headers).find(([key]) => key.toLowerCase() === name)?.[1];
}

export function responseType(span: NormSpan): string | undefined {
  const value = header(span, "response", "content-type");
  const type = Array.isArray(value) && value.length === 1 ? value[0] : value;
  if (typeof type !== "string") return undefined;
  const media = type.split(";", 1)[0]!.trim().toLowerCase();
  if (/^[a-z0-9!#$%&'*+.^_|~-]+\/[a-z0-9!#$%&'*+.^_|~-]+$/.test(media)) return media;
}

// @spec A request preference is not proof of the response the caller received.
// @link repo://spec/trace-harness.md#http-response-interaction
export function httpResponseFacts(span: NormSpan): Record<string, string> {
  const content_type = responseType(span);
  if (!content_type) return {};
  if (["text/event-stream", "application/x-ndjson", "application/json-seq", "application/stream+json"].includes(content_type)) {
    return { content_type, interaction: "server_streaming" };
  }
  if (content_type === "application/json" || content_type.endsWith("+json")) return { content_type, interaction: "unary" };
  return { content_type };
}

function streamRequested(span: NormSpan): boolean {
  const accept = String(header(span, "request", "accept") ?? "");
  return accept.split(",").some(value => value.split(";", 1)[0]!.trim().toLowerCase() === "text/event-stream")
    || ["http.request.body", "http.request.body.json"].some(key => object(span.attr(key)).stream === true);
}

function responseKind(facts: Record<string, unknown>) {
  if (facts.interaction !== "server_streaming") return "http";
  return facts.content_type === "text/event-stream" ? "sse" : "stream";
}

export function callKind(node: Node): string {
  return node.kind === "http" ? responseKind(node.facts) : node.kind;
}

export function isHttpCall(kind: string): boolean {
  return kind === "http" || kind === "sse" || kind === "stream";
}

export interface HttpRequest {
  span: NormSpan;
  spans: NormSpan[];
  api: Endpoint;
  kind: ReturnType<typeof responseKind>;
  ordinary: boolean;
}

export function httpRequests(context: TraceContext): HttpRequest[] {
  const endpoints = new Map<string, Endpoint>();
  for (const span of context.spans.values()) {
    const api = httpEndpoint(span);
    if (api) endpoints.set(span.span_id, api);
  }
  const peers = new Map<string, NormSpan[]>();
  const paired = new Set<string>();
  const children = new Map<string | undefined, NormSpan[]>();
  for (const span of context.spans.values()) {
    const siblings = children.get(span.parent_span_id) ?? [];
    siblings.push(span);
    children.set(span.parent_span_id, siblings);
    const parent = span.parent_span_id ? context.spans.get(span.parent_span_id) : undefined;
    if (endpoints.has(span.span_id) && parent && endpoints.has(parent.span_id)
      && span.attr("span.kind") === "server" && parent.attr("span.kind") === "client") {
      const group = peers.get(parent.span_id) ?? [];
      group.push(span);
      peers.set(parent.span_id, group);
      paired.add(span.span_id);
    }
  }
  const requests: HttpRequest[] = [];
  const view = context.tree();
  for (const [id, [method, target, initialRoute]] of endpoints) {
    if (paired.has(id)) continue;
    const span = context.spans.get(id)!;
    const servers = peers.get(id) ?? [];
    const spans = [span, ...servers];
    const route = (servers.length && endpoints.get(servers[0]!.span_id)![2]) || initialRoute;
    const evidence = [...spans, ...spans.flatMap((member) => (children.get(member.span_id) ?? []).filter((child) => ["request-body", "response-body"].includes(child.name)))];
    let facts: Record<string, unknown> = {};
    for (const item of evidence) {
      const owner = view.by_span.get(item.span_id);
      facts = owner?.kind === "http" && owner.facts.content_type ? owner.facts : httpResponseFacts(item);
      if (facts.content_type) break;
    }
    const kind = responseKind(facts);
    const streaming = kind !== "http" || (!facts.interaction && evidence.some(streamRequested));
    let ordinary = !streaming && !MODEL_URL_MARKS.some((mark) => route.includes(mark));
    let ancestor: NormSpan | undefined = span;
    const seen = new Set<string>();
    while (ordinary && ancestor && !seen.has(ancestor.span_id)) {
      seen.add(ancestor.span_id);
      if (view.by_span.get(ancestor.span_id)?.kind === "model-call") { ordinary = false; break; }
      ancestor = ancestor.parent_span_id ? context.spans.get(ancestor.parent_span_id) : undefined;
    }
    requests.push({ span, spans, kind, api: [method, target, route], ordinary });
  }
  return requests;
}
