import { Transport as ManagedTransport } from "../src/transport";
import { expect, test, spyOn } from "bun:test";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describeOpenSearchError, OpenSearchEngine, OpenSearchClient, openOpenSearch } from "../src/search/opensearch";
import { DirectTransport, type TcpPath } from "../src/transport";
import { Client } from "@opensearch-project/opensearch";
import { TimeoutError, ToolboxError } from "../src/errors";

async function serve(handler: (request: IncomingMessage, response: ServerResponse) => void) {
  const server = createServer(handler);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const endpoint = { host: "127.0.0.1", port: (server.address() as { port: number }).port };
  return { endpoint, close: async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  } };
}

test("OpenSearch probes real driver connections, falls back, and reuses the selected route", async () => {
  const requests: string[] = [];
  const server = await serve((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    expect(req.headers.authorization).toBe(`Basic ${Buffer.from("reader:secret").toString("base64")}`);
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(req.url?.endsWith("_count") ? { count: 12 } : { hits: { hits: [] } }));
  });
  const routes: unknown[] = [];
  let connects = 0;
  const fallback: TcpPath = { kind: "tcp", name: "pod-relay", connect: async () => { connects++; return server.endpoint; } };
  const client = new OpenSearchClient(async () => ({ node: "http://unreachable.invalid:9200", auth: { username: "reader", password: "secret" }, requestTimeoutMs: 500 }), new ManagedTransport([new DirectTransport(), fallback]), { onRoute: route => routes.push(route) });
  try {
    await Promise.all([client.initialize(), client.initialize()]);
    expect(await client.count("spans", { match_all: {} })).toBe(12);
    await client.search("spans", { query: { match_all: {} } });
    expect(connects).toBe(1);
    expect(routes).toEqual([{ transport: "pod-relay", reason: "ConnectionError" }]);
    expect(requests).toEqual(["HEAD /", "POST /spans/_count", "POST /spans/_search"]);
  } finally { await client.dispose(); await server.close(); }
});

test.each([401, 403, 500])("OpenSearch HTTP %s during preparation does not change route", async status => {
  const server = await serve((_req, res) => { res.writeHead(status); res.end(); });
  let fallback = 0;
  try {
    await expect(openOpenSearch(async () => ({ node: `http://127.0.0.1:${server.endpoint.port}`, auth: {} }), new ManagedTransport([new DirectTransport(), { kind: "tcp", name: "unexpected", connect: async endpoint => { fallback++; return endpoint; } }]))).rejects.toMatchObject({ statusCode: status });
    expect(fallback).toBe(0);
  } finally { await server.close(); }
});

test.each(["count", "search", "request"] as const)("OpenSearch %s disconnect is not replayed", async operation => {
  let reads = 0;
  let fallback = 0;
  const server = await serve((req, res) => {
    if (req.method === "HEAD") res.end();
    else { reads++; req.socket.destroy(); }
  });
  const client = await openOpenSearch(async () => ({ node: `http://127.0.0.1:${server.endpoint.port}`, auth: {}, requestTimeoutMs: 500 }), new ManagedTransport([new DirectTransport(), { kind: "tcp", name: "unexpected", connect: async endpoint => { fallback++; return endpoint; } }]));
  try {
    const pending = operation === "request" ? client.request("/_cat/indices") : client[operation]("spans", {});
    await expect(pending).rejects.toThrow();
    expect(reads).toBe(1);
    expect(fallback).toBe(0);
  } finally { await client.dispose(); await server.close(); }
});

test("OpenSearch exhausted routes retain a safe connection phase and the driver cause", async () => {
  let attempts = 0;
  const route: TcpPath = { kind: "tcp", name: "failed", connect: async () => {
    attempts++;
    throw Object.assign(new Error("private endpoint"), { code: "ENOTFOUND" });
  } };
  const error = await openOpenSearch(async () => ({ node: "http://search:9200", auth: {} }), new ManagedTransport([route, route])).catch(error => error);
  expect(attempts).toBe(2);
  expect(error).toMatchObject({ kind: "connection_failed", code: "ENOTFOUND", cause: { code: "ENOTFOUND" } });
  expect(error.message).toBe("OpenSearch connect failed (ENOTFOUND)");
});

test("OpenSearch disposal aborts an in-flight probe without starting another route", async () => {
  let started!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  const server = await serve(() => started());
  let fallback = 0;
  const client = new OpenSearchClient(async () => ({ node: `http://127.0.0.1:${server.endpoint.port}`, auth: {}, requestTimeoutMs: 30_000 }), new ManagedTransport([new DirectTransport(), { kind: "tcp", name: "unexpected", connect: async endpoint => { fallback++; return endpoint; } }]));
  const pending = client.initialize().catch(error => error);
  try {
    await ready;
    const closing = client.dispose();
    expect(client.dispose()).toBe(closing);
    await closing;
    expect(await pending).toBeInstanceOf(Error);
    expect(fallback).toBe(0);
  } finally { await client.dispose(); await server.close(); }
});

test("OpenSearch routed HTTPS preserves TLS identity against a Node server", async () => {
  const fixtures = fileURLToPath(new URL("./fixtures/pod-log-tls/", import.meta.url));
  const server = spawn("node", ["--input-type=module", "-e", `
    import { createServer } from 'node:https';
    import { readFileSync } from 'node:fs';
    const dir = ${JSON.stringify(fixtures)};
    const server = createServer({key: readFileSync(dir+'server-key.pem'), cert: readFileSync(dir+'server-cert.pem')}, (req,res) => {
      console.log('sni='+req.socket.servername); res.end();
    });
    server.listen(0,'127.0.0.1',()=>console.log(server.address().port));
  `], { stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  server.stdout.on("data", chunk => { output += chunk; });
  const port = await new Promise<number>((resolve, reject) => {
    server.stdout.once("data", chunk => resolve(Number(String(chunk).trim())));
    server.once("error", reject);
    server.once("exit", () => reject(new Error("TLS fixture exited")));
  });
  const client = new OpenSearchClient(async () => ({ node: "https://search.internal:9200", auth: {}, requestTimeoutMs: 1000 }), new ManagedTransport([{ kind: "tcp", name: "pod-relay", connect: async () => ({ host: "127.0.0.1", port }) }]));
  try { await client.initialize(); expect(output).toContain("sni=search.internal"); }
  finally { await client.dispose(); server.kill(); await new Promise<void>(resolve => server.once("exit", () => resolve())); }
});

test("OpenSearch probe timeout advances to the next route", async () => {
  const stalled = await serve(() => {});
  const healthy = await serve((_req, res) => res.end());
  const routes: unknown[] = [];
  let client: OpenSearchClient | undefined;
  try {
    client = await openOpenSearch(async () => ({ node: `http://127.0.0.1:${stalled.endpoint.port}`, auth: {}, connectTimeoutMs: 30 }), new ManagedTransport([new DirectTransport(), { kind: "tcp", name: "pod-relay", connect: async () => healthy.endpoint }]), { onRoute: route => routes.push(route) });
    expect(routes).toEqual([{ transport: "pod-relay", reason: "ETIMEDOUT" }]);
  } finally { await client?.close(); await stalled.close(); await healthy.close(); }
});

test("OpenSearch connect deadline does not shorten a subsequent query deadline", async () => {
  const server = await serve((req, res) => {
    if (req.method === "HEAD") res.end();
    else setTimeout(() => { res.setHeader("content-type", "application/json"); res.end('{"count":12}'); }, 80);
  });
  let client: OpenSearchClient | undefined;
  try {
    client = await openOpenSearch(async () => ({ node: `http://127.0.0.1:${server.endpoint.port}`, auth: {}, connectTimeoutMs: 30, requestTimeoutMs: 500 }), new ManagedTransport([new DirectTransport()]));
    expect(await client.count("spans", {})).toBe(12);
  } finally { await client?.close(); await server.close(); }
});

test("OpenSearch mapping deadline advances routes and a late mapping cannot start another probe", async () => {
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  let probes = 0;
  const server = await serve((_req, res) => { probes++; res.end(); });
  const routes: unknown[] = [];
  const client = new OpenSearchClient(async () => ({ node: "http://search.internal:9200", auth: {}, connectTimeoutMs: 40, acquireTimeoutMs: 1000 }), new ManagedTransport([
      { kind: "tcp", name: "slow", connect: async () => { await blocked; return server.endpoint; } },
      { kind: "tcp", name: "ready", connect: async () => server.endpoint },
    ]), { onRoute: route => routes.push(route) });
  try {
    await client.initialize();
    release();
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(probes).toBe(1);
    expect(routes).toEqual([{ transport: "ready", reason: "ETIMEDOUT" }]);
  } finally { release(); await client.dispose(); await server.close(); }
});

test.each([
  ["total acquisition", 1000, 20],
  ["last route", 20, 1000],
] as const)("OpenSearch %s deadline retains the shared timeout kind", async (_phase, connectTimeoutMs, acquireTimeoutMs) => {
  const error = await openOpenSearch(async () => ({ node: "http://search.internal:9200", auth: {}, connectTimeoutMs, acquireTimeoutMs }), new ManagedTransport([{ kind: "tcp", name: "blocked", connect: () => new Promise(() => {}) }])).catch(error => error);
  expect(error).toBeInstanceOf(TimeoutError);
  expect(error).toBeInstanceOf(ToolboxError);
  expect(error).toMatchObject({ kind: "timeout", code: "ETIMEDOUT" });
});

// @case id=opensearch_stalled_probe,desc=`Driver never settles`,expect=`Abort request and retain safe timeout diagnostics`
test("OpenSearch probe enforces its deadline and logs without leaking driver metadata", async () => {
  const logs: string[] = [];
  let aborted = 0;
  const request = Object.assign(new Promise<unknown>(() => {}), { abort: () => { aborted++; } });
  const engine = new OpenSearchEngine({ node: "http://reader:secret@search:9200/?token=hidden", auth: {},
    onDiagnostic: line => logs.push(line) }, {
    ping: () => request, close: async () => {},
    count: async () => ({ body: { count: 0 } }), search: async () => ({ body: {} }),
  });
  await expect(engine.ping(undefined, 20)).rejects.toMatchObject({ kind: "timeout" });
  expect(aborted).toBe(1);
  expect(logs.join("\n")).toContain("target=http://search:9200");
  expect(logs.join("\n")).toContain("code=ETIMEDOUT");
  expect(logs.join("\n")).not.toMatch(/secret|hidden|reader/);
  await engine.close();
});

test("OpenSearch caller cancellation aborts the SDK request and preserves the caller's reason", async () => {
  const controller = new AbortController();
  const reason = new Error("caller stopped waiting");
  let aborted = 0;
  let reject!: (error: unknown) => void;
  const request = Object.assign(new Promise<unknown>((_resolve, fail) => { reject = fail; }), {
    abort: () => { aborted++; reject(new Error("driver request aborted")); },
  });
  const engine = new OpenSearchEngine({ node: "http://search:9200", auth: {} }, {
    ping: () => request, close: async () => {},
    count: async () => ({ body: { count: 0 } }), search: async () => ({ body: {} }),
  });
  const probe = engine.ping(controller.signal);
  controller.abort(reason);
  await expect(probe).rejects.toBe(reason);
  expect(aborted).toBe(1);
  await engine.close();
});

test("OpenSearch count rejects incomplete results and cancels the driver request", async () => {
  let aborted = 0;
  const stalled = Object.assign(new Promise<{ body: { count: number } }>(() => {}), { abort: () => { aborted++; } });
  let calls = 0;
  const engine = new OpenSearchEngine({ node: "http://search:9200", auth: {} }, {
    ping: async () => {}, close: async () => {}, search: async () => ({ body: {} }),
    count: () => ++calls === 1 ? Promise.resolve({ body: { count: 0, _shards: { failed: 1 } } }) : stalled,
  });
  await expect(engine.count("spans", {})).rejects.toMatchObject({ kind: "invalid_response" });
  const controller = new AbortController();
  const count = engine.count("spans", {}, controller.signal);
  const reason = new Error("stop counting");
  controller.abort(reason);
  await expect(count).rejects.toBe(reason);
  expect(aborted).toBe(1);
  await engine.close();
});

test("OpenSearch error diagnostics preserve safe cause codes and status without payloads", () => {
  const error = Object.assign(new Error("password=private"), { meta: { statusCode: 403, body: "private" },
    cause: Object.assign(new Error("private"), { code: "ECONNRESET" }) });
  const description = describeOpenSearchError(error);
  expect(description).toContain("status=403");
  expect(description).toContain("code=ECONNRESET");
  expect(description).not.toContain("private");
});

test("OpenSearch real socket timeout retains probe diagnostics and releases the connection", async () => {
  const server = await serve(() => {});
  const logs: string[] = [];
  try {
    await expect(openOpenSearch(async () => ({ node: `http://127.0.0.1:${server.endpoint.port}`, auth: {}, connectTimeoutMs: 50 }), new ManagedTransport([new DirectTransport()]), { onDiagnostic: line => logs.push(line) })).rejects.toMatchObject({ kind: "timeout" });
    expect(logs.join("\n")).toContain("OpenSearch route start transport=direct");
    expect(logs.join("\n")).toContain("OpenSearch connect failed");
  } finally { await server.close(); }
});


test("OpenSearch cleanup cannot wait forever after a failed probe", async () => {
  const logs: string[] = [];
  const engine = new OpenSearchEngine({ node: "http://search:9200", auth: {}, onDiagnostic: line => logs.push(line) }, {
    ping: async () => {}, close: () => new Promise<void>(() => {}),
    count: async () => ({ body: { count: 0 } }), search: async () => ({ body: {} }),
  });
  await expect(engine.close()).rejects.toMatchObject({ kind: "timeout" });
  expect(logs.join("\n")).toContain("OpenSearch close failed");
}, 3000);

// @case id=opensearch_primary_error,desc=`Probe fails and driver cleanup stalls`,expect=`Retain original error and separate cleanup diagnostics`
test("OpenSearch cleanup timeout preserves the primary probe error without fallback", async () => {
  const primary = Object.assign(new TypeError('The "options.servername" property is invalid. Received secret'), { code: "ERR_INVALID_ARG_VALUE" });
  const probe = spyOn(OpenSearchEngine.prototype, "ping").mockRejectedValue(primary);
  const close = spyOn(Client.prototype, "close").mockImplementation(() => new Promise(() => {}));
  const logs: string[] = [];
  let fallback = 0;
  try {
    const error = await openOpenSearch(async () => ({ node: "https://search:9200", auth: {} }), new ManagedTransport([new DirectTransport(), { kind: "tcp", name: "unexpected", connect: async endpoint => { fallback++; return endpoint; } }]), { onDiagnostic: line => logs.push(line) }).catch(error => error);
    expect(error).toBeInstanceOf(AggregateError);
    expect(error.cause.cause).toBe(primary);
    expect(fallback).toBe(0);
    expect(logs.join("\n")).toContain("OpenSearch close failed error=TimeoutError");
    expect(logs.join("\n")).toContain("cause=error=TypeError argument=options.servername code=ERR_INVALID_ARG_VALUE");
    expect(logs.join("\n")).not.toContain("secret");
  } finally { probe.mockRestore(); close.mockRestore(); }
}, 4000);

test("OpenSearch cleanup rejection prevents fallback and remains visible to the owner", async () => {
  const primary = Object.assign(new Error("private"), { code: "ECONNREFUSED" });
  const probe = spyOn(OpenSearchEngine.prototype, "ping").mockRejectedValueOnce(primary).mockResolvedValue(undefined);
  const close = spyOn(OpenSearchEngine.prototype, "close").mockRejectedValueOnce(new Error("cleanup failed")).mockResolvedValue(undefined);
  const routes: unknown[] = [];
  let client: OpenSearchClient | undefined;
  try {
    await expect(openOpenSearch(async () => ({ node: "http://search:9200", auth: {} }), new ManagedTransport([new DirectTransport(), { kind: "tcp", name: "fallback", connect: async endpoint => endpoint }]), { onRoute: route => routes.push(route) })).rejects.toBeInstanceOf(AggregateError);
    expect(routes).toEqual([]);
  } finally { await client?.close(); probe.mockRestore(); close.mockRestore(); }
});

test("OpenSearch invalid-argument diagnostics omit values and unrecognized messages", () => {
  for (const message of ['The "options.servername" property is invalid. Received secret', "The property 'options.servername' must be valid. Received secret"]) {
    const description = describeOpenSearchError(Object.assign(new TypeError(message), { code: "ERR_INVALID_ARG_VALUE" }));
    expect(description).toContain("argument=options.servername");
    expect(description).not.toContain("secret");
  }
  expect(describeOpenSearchError(Object.assign(new TypeError("private payload"), { code: "ERR_INVALID_ARG_VALUE" }))).not.toContain("private");
});
