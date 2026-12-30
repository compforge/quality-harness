# Harness Toolbox

Client, ClientProvider, DataSource, EnvironmentContext and ClientManager are owned by the sibling TypeScript package
`@compforge/harness-common`. Toolbox provides protocol implementations and transports;
its lifecycle entrypoints re-export the same common symbols.

Shared infrastructure for diagnostic tools, test runners and business adapters. Use the same
clients to access HTTP(S), Kubernetes, MySQL, Redis, OpenSearch and S3-compatible object storage without depending on a particular
command, plugin protocol, test model or verdict.

The package supports Node.js 22+ and Bun. Install with `npm install @compforge/harness-toolbox`.
Use `@compforge/harness-toolbox/duration` to parse a positive duration such as `30m` or `2d` into milliseconds.
`searchAfterPages` from `@compforge/harness-toolbox/search/opensearch/search-after` yields raw OpenSearch
hit pages with a caller supplied query and stable sort. It streams pages without owning the client or
claiming snapshot consistency; callers supply cancellation and decide how to persist or verify results.
Protocol adapters have separate entry points; importing lifecycle or transport contracts does
not load database or Kubernetes drivers.

## Sharing a transport

Borrow `clients.get(DirectTransport.provider(scope, cooldownMs))` from the same root manager to share
direct TCP reachability across MySQL, Redis and OpenSearch clients. The default cooldown is 30 seconds.
A confirmed connect failure affects only that host and port on that instance. The next borrower after
cooldown probes the address. Each client still owns its own authentication and session.
For Kubernetes Service discovery and shared tunnels, use
`clients.get(ServicePortForwardTransport.provider(environment, namespace))`. The [Pod relay example](#shared-pod-relay-transport)
uses the same environment for discovery and exec. See the [access model](../../../docs/common/access.md) for ownership and recovery.

A `TcpPath` can supply a mapping callback alone. A managed `TcpTransport` also exposes lifecycle,
identity, state and per-address reachability. A local tunnel failure cannot establish remote reachability.

## HTTP requests

`HttpClient` borrows the same `Transport` as other protocol clients, keeping the logical Host and
TLS identity even when the socket goes through a port-forward. Limits include the response body;
statuses and redirects are returned without retries or redirect following.

```ts
import { ClientManager } from "@compforge/harness-common";
import { HttpClient } from "@compforge/harness-toolbox/http";
import { DirectTransport } from "@compforge/harness-toolbox/transport";

const clients = new ClientManager();
try {
  const route = await clients.get(DirectTransport.provider());
  const http = await clients.create({ createClient: (_clients, signal) => new HttpClient(
    { endpoint: "https://service.example" }, route,
    { concurrency: 4, connectTimeoutMs: 5000, requestTimeoutMs: 10000, maxResponseBytes: 1024 * 1024 },
    { signal },
  ) });
  const response = await http.request("/health");
  console.log(response.status, new TextDecoder().decode(response.body));
  await http.dispose(); // The shared route remains available until root disposal.
} finally { await clients.dispose(); }
```

For direct access to a Kubernetes Service, create the shared route with
`await DirectTransport.forService(kube, { name: "api", namespace: "app" })`, where
`kube` is the target environment's KubernetesAccess. Use the logical Service URL
in HttpClient. The route reads the Service once and dials its ClusterIP on the
configured Service port, preserving HTTP Host and TLS identity. Services without
a ClusterIP (headless or ExternalName) retain their configured hostname. A failed
Service lookup is reported to the caller.

## File sources

A FileDataSource is a caller-declared acquisition group. Use `LocalFileDataSource` for local paths
or `PodFileDataSource` for paths in one explicit namespace/Pod/container. Both extend Common's
`FileDataSource`; no additional id/kind wrapper is required.

```ts
import { ClientManager } from "@compforge/harness-common";
import { LocalFileDataSource, PodFileDataSource } from "@compforge/harness-toolbox/file";

const source = new LocalFileDataSource(["./config.yaml", "./secret/config.yaml"], { concurrency: 2 });
const clients = new ClientManager();
try {
  const file = await clients.get(source);
  const results = await file.read({ maxBytes: 1024 * 1024, maxTotalBytes: 2 * 1024 * 1024, timeoutMs: 15_000 });
  for (const result of results) {
    if (result.status === "error") console.error(result.path, result.error.message);
    else console.log(result.path, new TextDecoder("utf-8", { fatal: true }).decode(result.bytes));
  }
} finally { await clients.dispose(); }

// Resolve Workloads first. This entire group is fetched through one exec session.
const podSource = new PodFileDataSource(environment,
  { namespace: "app", pod: "worker-abc", container: "worker" },
  ["/etc/app/config.yaml", "/etc/app/secret/config.yaml"], { concurrency: 2 });
```

Every read reopens all declared paths and returns one ordered result per path. Empty files succeed;
missing, denied, nonregular and oversized files return individual errors with no partial bytes.
An error in one file does not discard sibling results. Per-file limits reset for each path; the total
budget bounds retained decoded bytes, including incomplete files. Queueing and the whole group
share one deadline. Cancellation, total-budget exhaustion, deadline and transport/protocol failure
reject the operation. Sources share clients, never previous file contents.

Pod groups use one exec and require `sh`, `head -c`, `base64` and `tr`. Paths remain positional
arguments even when they contain shell syntax or newlines. Indexed base64 records carry raw binary
bytes plus each file's exit status; truncated or malformed records reject without replay. No remote
temporary files are written. Local reads allow symlinks to regular files and reject nonregular files.
Keep the path and Pod target on evidence; grouping guarantees neither an atomic filesystem snapshot
nor application configuration precedence. A Pod name is not a UID fence; callers needing incarnation
guarantees must check discovery around collection. File clients borrow root Kubernetes access and
never close it themselves.

Version 0.4.2 requires Common 0.5.4. Replace single path arguments with arrays, supply `maxTotalBytes`,
and handle per-file results. Publish Common before Toolbox; this change has no single-file legacy adapter.

## Redis sources

`RedisClient` owns resolved configuration and reusable node connections. Use `clusterType` to
select `single`, `cluster` or `sentinel`; `endpoints` contains that mode's seed addresses. Sentinel
configuration additionally provides `sentinelMasterName` and optional Sentinel credentials,
separate from data-node credentials. Cluster connections require database zero.

Supply one `Transport`, with ordered TCP paths where needed. Only mapping or handshake network
failures advance to the next transport; authentication and TLS verification failures stop immediately.
`connectTimeoutMs` bounds each route (mapping and handshake); it defaults to the command
`timeoutMs`. `acquireTimeoutMs` bounds all candidates together and defaults to the per-route budget
times the number of routes. A spent total budget does not start another route.
`onRoute` reports the selected route and the preceding failure code without credentials.

`client.topology()` refreshes topology using the same connections and route policy as
`client.access.connection(endpoint, database)`. A root signal cancels connection preparation and
active commands. Commands and pipelines are sent once, with no offline queue or automatic replay;
a subsequent acquisition replaces an unhealthy connection. The caller owns `dispose()` and transport
cleanup, and diagnostics own sampling policy and collected observations.

## Kubernetes resources

Borrow a root `KubernetesAccess` through `KubernetesEnvironment` and `ClientManager`. Use
`get(ref)` and `list(query)` for resource reads; `inNamespace(namespace)` binds a borrowed view
to a namespace without creating a second client or pool:

```ts
const kube = await clients.get(environment);
const ns = kube.inNamespace("app");
const service = await ns.get({ apiVersion: "v1", resource: "services", name: "api" });
const pods = await ns.list({ apiVersion: "v1", resource: "pods", labelSelector: "app=api" },
  { timeoutMs: 15_000, signal });
```

`resource` is the plural REST resource name, not a Kind or kubectl alias. Explicit API versions
support built-in resources and custom resources without a discovery request or local allowlist.
The root uses its configured namespace unless the query overrides it; namespace views enforce
their bound namespace. Resource objects and list metadata are returned intact. List requests
accept label/field selectors and explicit `limit`/`continue` pages; they do not silently read all pages.
Errors are `KubernetesError` objects carrying a stable kind and the HTTP status when available.
Callers retain the query with their evidence; resource operations do not produce shell command results.

The root owns one HTTP transport with keep-alive connections shared across namespaces and resource
kinds. Authentication refreshes on each request. TLS/proxy identity changes select a new pool and
retire the previous one after its active reads finish. Requests have bounded bytes and a deadline
covering queueing, authentication and body consumption. `dispose()` cancels work, waits for tracked
operations, and closes connections. Views and injected borrowed resource readers have no ownership
of that lifecycle. Direct reads are the default. For repeated observations, pass `useCache: true`
in the Kubernetes client or environment options. Complete lists then share a LIST/WATCH per collection
and selector. During cold start or disconnection, the same `list()` reads directly from the API.
Explicit pages and individual object reads always go to the API.

Native resource access uses kubeconfig authentication, TLS and explicit `proxy-url`. It does not
select transports based on shell proxy environment variables. `exec` and `forward` are separate
streaming operations; their implementation does not intercept resource reads. `KubernetesAccess`
has no `run(argv)` method. Concurrency remains caller-configured rather than inferred from pool size.

## Workload discovery

Borrow a KubernetesAccess through KubernetesEnvironment and the shared ClientManager lifecycle, then call
`client.resolveWorkload(workload, environmentId)`. The ID is a stable target identity from your
environment registry, not a display name or kubeconfig path. The Workload's namespace overrides the client's default.
Resource, Service selector and labels locations return all matching Pod incarnations without
readiness filtering; successful empty discovery returns an empty array. Missing resources,
selectorless Services and failed access raise KubernetesError.

The resource path uses client-node kubeconfig authentication/TLS and bounded native JSON reads,
not kubectl error text. Configure request timeout, concurrency and response bytes with the
client's ResourceLimits constructor argument. Exec uses the same root capacity/byte policy
with a separate slot pool; its per-call timeout defaults to that policy and covers queueing,
authentication, upgrade and execution. Explicit per-call timeouts support longer commands.

Output-only exec connects directly to the Pod exec WebSocket endpoint without a preliminary
Pod GET and requires `get pods/exec`. Commands with explicit stdin (including empty input) use
`kubectl exec -i`, which handles input EOF through SPDY/v5 on older and newer clusters. This
path requires a compatible kubectl on the Host, Pod read permission and `create pods/exec`
for SPDY (`get pods/exec` for WebSocket). The channel is selected before execution; failures
are never retried or replayed by Toolbox. The result's `command` records the actual channel.
Kubeconfig controls authentication, TLS and proxy access. Both paths share the root exec slot
pool, deadline, retained-output byte limit and cancellation. stdout/stderr remain separate;
native exec uses remote status and kubectl uses process exit status, retaining raw CLI stderr
without guessing structured HTTP error kinds. Streaming callers may set `collectStdout: false`
and enforce their own total byte budget; individual output chunks remain bounded. Root disposal
cancels active and queued sessions and waits for the local kubectl process to exit.
Output-only sessions accept v4/v5. Bun does not expose HTTP upgrade rejection status, so those
failures retain an unknown connection error. Native exec with a kubeconfig proxy requires Node:
Bun cannot reliably release proxy sockets or preserve TLS name overrides. This restriction does
not apply to the kubectl stdin path. Neither path bypasses proxy or TLS checks.
Port-forward also uses kubectl.
See [the shared Workload model](../../../docs/common/runtime.md#workload).

```ts
import { ClientManager, EnvironmentContext } from "@compforge/harness-toolbox";
import { KubernetesEnvironment } from "@compforge/harness-toolbox/kubernetes/environment";

const clients = new ClientManager();
try {
  const ctx = new EnvironmentContext(
    new KubernetesEnvironment("dev",
      { kubeconfig: "/config/cluster", context: "dev", namespace: "app" },
      { timeoutMs: 10_000, concurrency: 4, maxBytes: 8 * 1024 * 1024 }),
    clients, performance.now() + 30_000,
  );
  const kube = await ctx.clients.get(ctx.environment);
  const pods = await kube.resolveWorkload({
    name: "api", platform: "kubernetes",
    location: { kind: "resource", resource_kind: "Deployment", name: "api" },
  }, "cluster-a/runtime");
} finally {
  await clients.dispose();
}
```

The context does not cancel work automatically. Its budget is available as remainingMs;
the root owns cancellation and must join child work before disposing clients.

Catch ToolboxError from the root entry or `@compforge/harness-toolbox/errors`; use `kind` and
`code` for decisions. Native `cause` may contain sensitive details and is debug-only.
Connection acquisition deadlines and Redis handshake/command deadlines raise `TimeoutError`
from `@compforge/harness-toolbox/errors`. It extends `ToolboxError`, retaining
`kind: "timeout"` and `code: "ETIMEDOUT"`; OpenSearch preserves it unchanged.

For coordinated common/toolbox development, install and build common before installing toolbox:

```sh
# From sdks/typescript/toolbox
(cd ../common && bun install --frozen-lockfile && make build)
bun install --frozen-lockfile
make lint
make test
make build
```

The toolbox root override resolves common from `../common` only for local development;
the published dependency remains a registry version. Publish common before toolbox.
With common prepared, lint, unit tests and the toolbox build can run independently.
Run `make test-package` to build toolbox and exercise the distribution in its supported runtimes.

## Borrow a MySQL client

A data source identifies the data and access scope with `id()`. Its provider key also covers the
credentials, transport and timeouts that determine whether callers can share the client.
Borrow the route first so the root manager closes dependent clients before releasing the route.
Use `clients.create(factory)` for a fresh client that you intend to close early.

```ts
import { ClientManager, clientKey, type DataSource } from "@compforge/harness-toolbox";
import { MysqlClient } from "@compforge/harness-toolbox/db/mysql";
import { DirectTransport } from "@compforge/harness-toolbox/transport";

const target = { host: "localhost", port: 3306, database: "app", user: "reader", password: "..." };
const limits = { connectTimeoutMs: 5_000, queryTimeoutMs: 10_000 };
const clients = new ClientManager();
try {
  const route = DirectTransport.provider("local");
  const transport = await clients.get(route);
  const source: DataSource<MysqlClient> = {
    kind: "mysql",
    id: () => "local/app/reader",
    clientKey: clientKey("mysql", { target, limits, route: route.clientKey }),
    createClient: (_, signal) => new MysqlClient(target, transport, { ...limits, signal }),
  };
  const db = await clients.get(source);
  const rows = await db.database.query(db.target, "SELECT 1 AS value", []);
} finally {
  await clients.dispose();
}
```

Callers own credentials, authorization, query semantics, capacity and timeouts. MySQL can use
TCP or a Python-capable Pod; the latter needs PyMySQL. Transport fallback occurs only when
establishing a connection, never by replaying a failed SQL operation. Pod inputs use stdin.

## Log sources

A `PodLogDataSource` borrows access through the environment. Supply the UID and runtime container ID
from discovery. For `previous: true`, use the terminated container ID. Check the final status before
attributing any streamed records to the target.

```ts
import { ClientManager, type LogRecord } from "@compforge/harness-common";
import { ConcurrencyPool } from "@compforge/harness-toolbox/concurrency";
import { LogByteBudget } from "@compforge/harness-toolbox/log";
import { KubernetesEnvironment } from "@compforge/harness-toolbox/kubernetes/environment";
import { PodLogDataSource, type PodLogTarget } from "@compforge/harness-toolbox/kubernetes/pod/log/datasource";

async function capture(target: PodLogTarget, sinceTime: string, untilTime: string) {
  const clients = new ClientManager();
  try {
    const environment = new KubernetesEnvironment("sample", { namespace: target.namespace },
      { concurrency: 2, maxBytes: 1024 * 1024, timeoutMs: 5000 });
    const pool = new ConcurrencyPool(2);
    const budget = new LogByteBudget(1048576);
    const logs = await clients.get(new PodLogDataSource(environment, pool, budget));
    const records: LogRecord[] = [];
    const result = await logs.capture(target, {
      sinceTime, untilTime, timeoutMs: 10000, maxBytes: 65536, onRecord: record => records.push(record),
    });
    return { result, records: result.captureStatus === "unavailable" ? [] : records };
  } finally { await clients.dispose(); }
}
```

Share the pool and budget across sources in one execution. Repeated captures with both absolute
boundaries, the same instance and equal limits replay independent records within the client lifetime.
A per-call cancellation signal distinct from the root isolates that read. The client removes temporary
files on disposal. For 0.16, import `KubernetesAccess` from `kubernetes/access`, supply the environment to
`PodLogDataSource` and move per-read limits and sinks to `capture(target, options)`.
The shared pool and `LogByteBudget` replace the Pod-specific capture plan.

Other backends can implement Common's `LogClient<Target>` with a `LogCaptureSession` from
`@compforge/harness-toolbox/log`. Initialize and dispose the session with its owning client. Call
`session.capture(instanceKey, options, read)` with a backend-specific physical identity or
`undefined` to disable reuse. Honor the bounded request's signal and byte limit, emit through its
`onRecord`, and report actual bytes read and coverage. Unknown timestamps stay unset.

See [toolbox contracts](../../../docs/toolbox/README.md) for ownership and cross-language semantics.

## Access S3 objects

S3 uses the official AWS SDK behind the same managed lifecycle. Supply resolved connection
settings and explicit limits; the package does not discover business configuration or credentials.

```ts
import { ClientManager } from "@compforge/harness-toolbox";
import { S3DataSource } from "@compforge/harness-toolbox/s3";

const clients = new ClientManager();
try {
  const s3 = await clients.get(new S3DataSource({
    endpoint: "https://s3.example.com", region: "us-east-1",
    credentials: { accessKeyId: "...", secretAccessKey: "..." },
  }, { concurrency: 4, connectTimeoutMs: 5_000, requestTimeoutMs: 15_000 }));
  const object = await s3.headObject("artifacts", "runs/example.json");
  const prefix = await s3.readObject("artifacts", "runs/example.json", { maxBytes: 65_536 });
  // prefix.truncated distinguishes a bounded prefix from the complete object.
} finally {
  await clients.dispose();
}
```

`listObjects` and `listBuckets` return one explicitly bounded page with continuation tokens;
callers own traversal and total scan budgets. Bucket HEAD and versioning are also available.
Errors preserve SDK status/code: a failed HEAD is not converted to `exists=false`. Reads stop at
the byte cap and close the body; request deadlines include queueing and body consumption.
No automatic retries or implicit region redirects are exposed.

S3 `putObject` accepts a bounded byte buffer (`maxBytes` is required) and returns the ETag and
version ID. `deleteObject` accepts that version ID for exact cleanup in versioned buckets.
Both reuse the client concurrency, timeout, cancellation and single-attempt transport policy;
authorization, unique object keys and test-object cleanup belong to the caller.

For a mapped TCP transport, pass `{ key: "cluster/context identity", transport }` as the third
DataSource argument. The caller owns that transport's lifetime. Path-style addressing is required
for mapped routes; direct endpoints also support virtual-hosted buckets. Signed Host and TLS
identity remain the logical endpoint, not the forwarded address. Private CAs may be supplied
explicitly with `ca`; certificate verification stays enabled. Initialization prepares the client
and route without listing buckets or claiming that credentials have been validated.

S3 request failures are `S3Error` (a `ToolboxError`), with `kind`, protocol `code`, HTTP status,
request IDs and safe `toJSON()` details. The original SDK/network error remains in `cause` for
explicit diagnostic processing; do not serialize it without redaction. Caller/root cancellation
retains its original reason; client request deadlines become `S3Error` with kind `timeout`.
SDK `$metadata` remains available, but use `code` instead of the native SDK error `name`.

`putObject` also returns safe `response` metadata: HTTP status, RequestId, extended RequestId and attempts.

`presignGetObject(bucket, key, { expiresIn, versionId?, signal? })` returns a GET URL using
that client's endpoint, region and credentials. `expiresIn` is an explicit integer in seconds
(1–604800); temporary credentials may expire earlier. Signing performs no S3 request and
uses the client's cancellation, queue and deadline. Treat the returned URL as a bearer credential:
do not log or persist it. The caller owns HTTP download, response limits and content validation.

## Bounded MySQL reads

`MysqlClient.database.queryReadonly(target, sql, values, { timeoutMs, maxRows, maxBytes })` uses
the shared query slot and a disposable native session with `NO_BACKSLASH_ESCAPES`, a SELECT deadline,
and a READ ONLY transaction. Prepared execution binds values and retains rows incrementally,
returning `rows`, `columns`, `bytes`, `truncated`, and `truncation`. An extra row proves row truncation;
a row exceeding the remaining byte budget is not retained.

Callers own SQL classification, function policy, and least-privilege identities: READ ONLY alone
is not an arbitrary-SQL sandbox. This API requires MySQL 5.7.8+ `max_execution_time` and does not
fall back to Pod Python. Completion, truncation, timeout, and cancellation destroy the disposable
session without replay or changes to ordinary borrowed sessions. Disconnect does not prove immediate
server cancellation. The byte budget limits retained JSON rows, not individual wire packets or fields.

## Reusable bounded queries and read caches

For trusted, caller-owned SELECT statements, `queryLimited(database, target, statement, maxRows)`
appends an integer `LIMIT maxRows + 1` and returns `{ rows, truncated }`. SQL must not already have
LIMIT or a trailing terminator; the helper does not parse or rewrite arbitrary SQL. Business values
stay bound parameters. `limitedStatement` and `limitedRows` expose the same preparation/projection
for `Database.queryBatch`. `maxRows` must be a positive integer below 2147483647. These helpers
bound row count only: use `queryReadonly` when a disposable readonly session and byte/time budgets
are required.

`DataLoader` shares results, failures and in-flight work within one explicit read scope, similar to
Guava's LoadingCache but scoped to a single collection round. Consumers must not mutate shared results.
Use `withReadScope` to bind caller-approved database reads; do not use it for writes or polling.

```ts
import { DataLoader } from '@compforge/harness-toolbox/data-loader';
import { withReadScope, queryLimited } from '@compforge/harness-toolbox/db/mysql';

const scope = new DataLoader({
  maxEntries: 256, maxBytes: 4 * 1024 * 1024, signal: client.signal,
});
const reads = withReadScope(client.database, scope);
try {
  const page = await queryLimited(reads, client.target, {
    sql: 'SELECT id FROM items WHERE owner = ? ORDER BY id', values: [owner],
  }, 100);
} finally {
  await scope.close(); // Root still owns client.dispose().
}
```

Keys include full database identity, SQL and typed parameters as an opaque digest. Nonserializable
parameters bypass caching. Batch reads reuse cached entries and send misses as one ordered native
batch, or sequential queries when batching is unavailable. Failures are shared without replay;
use a new scope for fresh observations. This is not a consistent database snapshot.

Entry capacity includes failures and pending reads; new keys bypass caching when full. Serialized
result bytes bound retained results, excluding keys/errors and active operation memory. Oversized
or nonserializable results are returned but not retained. Scope close signals cancellation and joins
operations, including uncached reads. Operations must honor the signal for prompt cancellation;
MySQL reads retain their underlying client's timeout/cancellation policy. Adapter close owns neither
the scope nor the database. A waiter's optional signal to `scope.read` cancels only that waiter.

## Run a command in a Pod

Bind a runner to one authorized container. The host chooses the executable, checks the exit
status and bounds output. Pass arguments as an array and send request data as JSON on stdin.

```ts
import { PodCommandTransport } from "@compforge/harness-toolbox/transport";

const transport = new PodCommandTransport(async (argv, options) => {
  const result = await executor.exec({ pod, container }, [...argv], options);
  if (!result.ok) throw new Error("Pod operation failed");
  return result.stdout;
});
try {
  const output = await transport.run(["/bin/catalog", "lookup"], { id: "item-7" }, 5000);
  const item = JSON.parse(output);
} finally {
  await transport.dispose();
}
```

The runner receives a cancellation signal and timeout. It must honor them. The transport
returns stdout unchanged and never retries. Use `PodPythonTransport` for Python scripts.

## Shared Pod relay transport

`PodRelayTransport` opens TCP routes through an existing Running/Ready Pod. It discovers an
eligible container in the selected namespace (optionally restricted by a label selector); the
current implementation uses Python 3.8+ standard-library asyncio. Callers supply endpoints,
not a Pod name or interpreter. It creates no Pods and installs no packages. The selected Pod
must be able to resolve and reach each destination.

Create one transport in the root execution's ClientManager and lend it to all Service/protocol
clients. Its key describes cluster access and relay policy, never a Service or database identity.
Concurrent callers share Pod discovery, one relay process and one forward per host/port. Database
credentials and connections remain owned by their protocol clients.

```ts
import { ClientManager } from "@compforge/harness-common";
import { KubernetesEnvironment } from "@compforge/harness-toolbox/kubernetes/environment";
import { PodRelayTransport } from "@compforge/harness-toolbox/transport";

const clients = new ClientManager();
try {
  const environment = new KubernetesEnvironment("sample", { namespace: "app" },
    { concurrency: 2, maxBytes: 1024 * 1024, timeoutMs: 5000 });
  const relay = await clients.get(PodRelayTransport.provider(environment, {
    namespace: "app", selector: "diagnostic-relay=eligible",
    startupTimeoutMs: 5000, connectTimeoutMs: 5000,
    maxConnections: 16, maxTargets: 8, maxCandidatePods: 8,
  }));
  // Pass this same transport instance to each protocol client; clients never dispose it.
  const address = await relay.connect({host: 'database.internal', port: 3306});
  // Connect the native protocol client to address; do not dispose relay in a Service.
} finally {
  await clients.dispose();
}
```

The host must authorize `list pods`, `create pods/exec` and `create pods/portforward`, including
running a temporary process in the selected container. List/discovery and each readiness operation
use startupTimeoutMs; candidate Pod count, target count and aggregate live relay connections are
bounded separately. List pods is namespace scoped. Relay listeners bind only to Pod loopback and
local forwards only to host loopback. Control messages contain destinations, never DB credentials.

Disposal closes forwards and the exec stream; EOF closes remote listeners/connections. If an exec
connection is lost without EOF, a 30-second heartbeat lease bounds remote process lifetime.
A dead relay invalidates its routes and fails callers; no SQL or other protocol operation is replayed.
The root should finish or cancel protocol work before disposing the transport.

### OpenSearch connection preparation

`openOpenSearch` probes the resolved endpoint before returning. It tries the supplied TCP transports
in order only for connection failures; HTTP authorization/server errors stop preparation, and failed
reads are never replayed on another route. `onRoute` reports the selected transport and safe fallback
reason. The caller owns shared transports such as `PodRelayTransport` and their cleanup.

Routed HTTPS preserves the original TLS server name. Bun disables HTTP keep-alive because its reused
socket recovery can replay a failed request below the driver; Node retains connection pooling.

## Kubernetes compute evidence

`kubernetes/compute` exports `collectClusterCompute` and `collectWorkloadCompute`. They borrow
ResourceAccess, use explicit deadlines/item/page budgets, and retain read coverage independently.
Use `client.clusterResources()` for Nodes and all-namespace Pods; normal client methods retain their
configured namespace. A forbidden cluster read records `permission_denied`; it does not block a
separate namespace-scoped Workload read. See [compute collection](../../../docs/toolbox/kubernetes.md#compute-evidence).

### Connection acquisition deadlines

MySQL, OpenSearch and Redis use the same acquisition lifecycle. `connectTimeoutMs` includes route mapping
and handshake/probe; optional `acquireTimeoutMs` bounds all routes together (default: per-route budget × route count).
Cancellation preserves the caller reason and prevents late mappings from starting a handshake. Query and command
timeouts remain separate, and failed operations are never replayed on another transport.

DataLoader accepts an optional `logger.debug(message)` and a non-sensitive `label`.
Diagnostics distinguish miss, wait, hit, bypass, not-retained and close using scope/read
identifiers, never keys, values or errors. Logging does not change retention or retry policy.

### Network connectivity

`@compforge/harness-toolbox/network` exports `probeConnectivity(endpoint, execute, {timeoutMs, signal?})`.
It consumes `Endpoint` from `@compforge/harness-common`. The result target retains optional
`name` and `description` fields. These labels stay out of the endpoint ID and remote command input.

```typescript
import type { Endpoint } from "@compforge/harness-common";
import { endpointFromUrl, validateEndpoint } from "@compforge/harness-toolbox/endpoint";

const endpoint: Endpoint = endpointFromUrl("https://storage.example:9443/object?signature=private", {
  name: "archive", description: "Long-term storage",
});
validateEndpoint(endpoint); // Pure validation; no DNS or I/O.
```

The URL projection drops credentials, path, query and fragment, and unbrackets IPv6 hosts.
HTTP(S), WS(S) and FTP have default ports. The `tls` scheme requires a port and sets `secure: true`.
Other schemes require an explicit port and default to `secure: false`.
`mysqlEndpoint` and `redisEndpoint` accept the host, port, encryption flag and optional display metadata.
Errors do not expose the original URL. Keep the full URL separately for resource access.

`secure` replaces `tls` in probe inputs and result targets. HTTPS/WSS/TLS require `secure: true`;
HTTP/WS reject it. With `secure: true`, this probe supports direct TLS for `https`, `wss`, and
explicit `tls` schemes. Other schemes, or a missing scheme, throw `ProtocolError` (a `ToolboxError` with `kind: "protocol"`, `code: "Unsupported"`)
before execution: protocol-negotiated encryption such as MySQL or STARTTLS is not implemented.
Without an encryption requirement, a successful TCP check does not prove application-protocol
availability or encryption. TLS remains the name of the observed handshake stage.

The caller supplies an executor in the consumer environment (host, Pod or sandbox),
which runs Python 3 with the supplied argv and stdin and enforces timeout/cancellation.
DNS, TCP and optional verified TLS have separate results and timings. Domain names,
IP literals and Kubernetes `service.namespace` names use the same API. There is no
implicit execution on the caller host or ICMP requirement. Network failure returns
evidence; missing Python, execution failure and incomplete output throw. TLS success
does not establish HTTP authorization, object access or application download policy.


### DNS-only probes

Use `probeDns` with the same executor to resolve a hostname without contacting the application's port.
The remote command uses only the Python 3 standard library. IP literals are rejected.

```ts
import { probeDns } from "@compforge/harness-toolbox/network";

const udp = await probeDns(endpoint, execute, { timeoutMs: 3000, signal });
const tcp = await probeDns(endpoint, execute, { timeoutMs: 3000, signal, transport: "tcp" });
```

- Direct queries default to UDP and an A record. Set `recordType: "AAAA"` for IPv6 addresses.
  The executor reads the first nameserver from `/etc/resolv.conf` and uses its search or domain
  settings and ndots. It tries up to six search suffixes and the bare name within one deadline.
  A trailing dot suppresses search expansion. A truncated UDP reply returns `TRUNCATED`.
- An explicit `resolver: { host: "192.0.2.53", port: 53 }` selects a numeric resolver and queries
  the exact hostname. Use a separate call for each transport or resolver you want to compare.
- Use `transport: "system"` without a resolver to observe `getaddrinfo` in the executor.
  Local hosts files and caches can answer this lookup. The result omits resolver attribution.

When readable, `resolvConf` contains the first 8 KiB of the executor's `/etc/resolv.conf` as UTF-8 text.
A longer file sets `resolvConfTruncated: true`. Direct resolver discovery still processes the full file.
The snapshot may include internal names and comments. System and explicit-resolver probes can run
without the file. For those probes the snapshot is context only. Automatic discovery needs a readable
file with a nameserver.

Inspect `attempts` for the queried names and errors, `addresses` for up to eight unique results,
and `elapsedMs` for elapsed time inside the executor. Only `NXDOMAIN` and `NODATA` advance to the
next search candidate. Socket errors such as `EPERM`, DNS replies such as `REFUSED` and socket
`TIMEOUT` return failed observations. Cancellation, executor timeout, missing configuration
and invalid executor output throw. The executor must enforce timeout and cancellation even if a
system lookup blocks.

## Kubernetes environment and AppArmor admission

`@compforge/harness-toolbox/kubernetes/environment-inspection` exports
`inspectKubernetesEnvironment(access, instance, {timeoutMs, signal?})`. Pass an existing Common
`WorkloadInstance`; the caller discovers and selects it (for example with `KubernetesAccess.resolveWorkload`).
The function reads that Pod, verifies its UID, reads `ip_forward` in the selected running container,
and gets only its associated Node's `operatingSystem`, `osImage`, `kernelVersion` and `architecture`.
It does not enumerate Nodes, select workloads or infer a host forwarding setting from the Pod namespace.

```ts
const result = await inspectKubernetesEnvironment({
  resources: client.clusterResources(),
  exec: client.exec.bind(client),
}, selectedInstance, { timeoutMs: 5_000, signal });
```

Use a cluster-scoped resource view: Pod GET supplies its namespace explicitly; Node GET has none.
The positive timeout is a shared request budget. Resource/exec adapters must honor the supplied timeout
and cancellation signal. Node and forwarding reads retain independent successes and sanitized issues;
`complete`, `partial` and `unavailable` describe coverage, not Service health. Cancellation throws.
A missing or changed Pod UID prevents exec and Node attribution. A same-name replacement during the later
name-addressed exec cannot be excluded atomically by Kubernetes; results describe a best-effort sample.

`@compforge/harness-toolbox/kubernetes/apparmor` exports
`probeAppArmorUnconfinedAdmission(executor, {namespace, serviceAccountName, image}, {timeoutMs, signal?})`.
The caller supplies an authorized `Executor.run` channel. The function uses an explicit namespace and
ServiceAccount impersonation with `create --dry-run=server`; it never persists a Pod. Results are
`allowed`, `denied` (explicit AppArmor Unconfined admission rejection), or `unknown` (including generic
RBAC, impersonation, timeout and transport failures). Acceptance does not verify Node runtime support.
The caller owns permissions, Service semantics, scheduling and borrowed client/executor cleanup.

### S3 read/write probe

`probeS3ReadWrite` from `@compforge/harness-toolbox/s3` performs a bounded PUT,
presigned GET, byte-for-byte validation and exact-version DELETE of a unique
`hello.txt` object containing `hello world`. The caller supplies the client,
bounded HTTP download function, cancellation signal, presign expiry, cleanup
timeout and optional key prefix. It must obtain authorization before invoking
the probe and keep the client alive through cleanup. The toolbox has no CLI,
Service or Health scope policy.

Results preserve step timing, safe response headers, RequestId, version and bounded
redacted response bodies. Confirmed uploads are cleaned up with an independent
deadline after download failure or cancellation. An uncertain upload retains its
key without assuming no object exists. No customer object is read or overwritten.

### OpenSearch health snapshot

`@compforge/harness-toolbox/search/opensearch/health` exports `probeOpenSearchHealth`. It accepts an already prepared
read-only client and a cancellation/deadline budget. It reads cluster health, allocation, disk watermarks,
index write blocks, shard state and cluster statistics, retaining independent acquisition gaps and
protocol-level warnings. It neither discovers application configuration nor registers Doctor checks.
Consumers choose whether a warning fails their check and attach their own evidence provenance.

## Public entry points

Only subpaths declared in `package.json` exports are supported. Client/protocol capabilities have
explicit entries; implementation helpers are private, independent of source file layout.

`@compforge/harness-toolbox/search/opensearch/health` exports `probeOpenSearchHealth`,
`groupOpenSearchObservations`, `analyzeOpenSearch`, `openSearchCapacityConclusion` and their
OpenSearch types. Collection returns observations and individual failures; analysis can be repeated
on a recorded `OpenSearchSnapshot` without I/O. Observation IDs use `opensearch-`, finding kinds
use `opensearch.`. Consumers own service identity, scope and business verdicts.

### MetricDB access

`MetricDBClient.connect(http, {url, headers}, signal)` detects the supported query dialect using
one constant-only `increase_prometheus` capability query. It does not inspect stored application metrics,
URL naming or compatible buildinfo versions. An explicit unsupported-function response selects Prometheus;
a successful vector response selects VictoriaMetrics semantics. Authentication, transport and ambiguous
responses fail without fallback. Hosts own HTTP budgets and cache the connected reader for their invocation.
Partial backend results preserve a warning alongside any returned samples. No exporter is scraped.


Pass `{url, username, password, collector?: {url, username?, password?}}` to configure query and scrape access.
An omitted collector shares the query endpoint and credentials. An explicit collector authenticates independently.
For separate origins, supply an async HTTP pool lookup `(url) => Promise<HttpApi>` to the constructor or
`connect`. The host sets HTTP response budgets.
`listScrapeTargets({state: "active"}, signal, onBody)` reads live targets and supplies the original HTTP 200
response bytes to the optional callback. `getScrapeConfig(signal, onYaml)` supplies original YAML before decoding jobs.
`matchesScrapeTarget(service, namespace, target)` matches Kubernetes discovery labels offline.
For tenant-qualified vmselect URLs, `findVMAgentCollectors` reads VM Operator Services and VMAgent remote-write destinations through a supplied Kubernetes resource reader. It returns candidate endpoints for the caller to verify. `listVMAgentInstances` provides self-monitoring label hints.

`findPrometheusCollectors` also resolves Prometheus Server Services in the VM namespace. It pairs vmselect with vminsert by VMCluster owner or, for Helm Deployments, by identical vmstorage membership on the read and write ports. It uses caller-supplied collector readers to verify each candidate's loaded `remote_write` destination and tenant. The caller verifies active targets and chooses a collector. Supply observed Kubernetes Services to `matchesScrapeTarget` to match Pod discovery labels against a Service selector when Service discovery labels are absent.

Both discovery functions return types that extend `MetricCollector`. The shared interface exposes the collector's kind, namespace, Service name and URL. Each discovery function also returns the topology details for its collector type.
Scrape reads work before calling `connectQuery(signal)` to detect the query dialect.

MetricDB client failures are `MetricDBError` instances with the shared `ToolboxError.kind` and optional `code`. Explicit caller cancellation propagates its reason.

Import `MetricDBClient`, `MetricDBError` and `MetricDBReader` from `@compforge/harness-toolbox/metricdb`.
Prometheus and VictoriaMetrics adapters live under `metricdb/prometheus` and
`metricdb/victoriametrics`; the shared client owns HTTP access and response validation.
Query results retain `data`, `warnings`, `infos` and optional `isPartial`.
Exact query bounds do not guarantee that all samples have reached storage.

### TraceDB

Import the reader for the configured backend. Both implement `TraceDBReader` from
`@compforge/harness-toolbox/tracedb`. The host owns and reuses the clients. Limit concurrent calls
to the pool size and pass a shared abort signal to bound total time across pages.

```ts
import { Agent } from "node:https";
import { TlsService } from "@volcengine/openapi/lib/services/tls/index.js";
import { APMPlusReader } from "@compforge/harness-toolbox/tracedb/apmplus";
import { JaegerReader } from "@compforge/harness-toolbox/tracedb/jaeger";

const pool = new Agent({ keepAlive: true, maxSockets: 2 });
const tls = new TlsService({
  region, host: "tls-" + region + ".volces.com", protocol: "https:", version: "0.3.0",
  accessKeyId, secretKey, sessionToken,
});
const cloud = new APMPlusReader({
  SearchLogs: (request, config) => tls.SearchLogs(request, {
    ...config, httpsAgent: pool, maxRedirects: 0,
  }),
}, { topicId, timeoutMs: 10000 });
const jaeger = new JaegerReader(openSearchClient, "jaeger-span-*");
const signal = AbortSignal.timeout(30000);
try {
  const page = await cloud.listSpans({ start, end, tags: { "test.id": "demo" }, limit: 50 }, signal);
  const hit = page.matches[0];
  if (hit) {
    const snapshot = await cloud.getTrace({
      traceId: hit.traceId, suggestTime: Math.floor(hit.startMs / 1000), maxSpans: 5000,
    }, signal);
  }
  const local = await jaeger.getTrace({ traceId, maxSpans: 5000 }, signal);
} finally {
  pool.destroy();
}
```

For a large Jaeger export, use the same selection for an optional count and the page iterator.
Omit `spanId` to read the entire trace. When present, both IDs are filtered by the server.
The caller controls the time budget, page size and persistence of each validated page.

```ts
const selection = { traceId, spanId };
const expected = await jaeger.countSpans(selection, signal);
let written = 0;
for await (const page of jaeger.spanPages({ ...selection, pageSize: 1000 }, signal)) {
  await writeSpans(page);
  written += page.length;
}
```

The iterator fetches the next page on demand. An error or cancellation leaves previously
written pages with the caller. A live index can change between requests, so a mismatch
between `written` and `expected` indicates incomplete or changed coverage. Matching counts
alone cannot guarantee a consistent snapshot.

Install `@volcengine/openapi` in the host and grant read-only TLS SearchLogs access to
the APMPlus span topic. Both operations use the same regional client and topic ID.
Discovery filters indexed `attributes.<key>` fields and rechecks exact tag values and span
start times in the half-open Unix-second window. TLS log time may lag the start, so the
search extends one hour beyond the end. Matches report start times in milliseconds.
For detail reads, `suggestTime` is Unix seconds and selects one hour on either side.
Without a hint the reader searches the last 24 hours. Older traces need a hint.

OpenSearch uses search_after and TLS uses Context. The TLS timeout covers all pages of
one read. Check `truncated` for limits and incomplete results. TLS hit counts can describe
a single page, so snapshots omit `reportedCount`. Coverage remains unknown even after
exhausting the cursor. APMPlus snapshots keep projected span metadata, status and token
counts. Jaeger snapshots retain native documents including tags and logs. Apply the target's data
policy before persisting either format. Empty results, rejected requests and malformed data are distinct.
