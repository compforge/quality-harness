# Trace Harness 2.0

## 1. Scope

Trace Harness defines a language-neutral pipeline for turning raw distributed-trace spans into
logical analysis nodes, measurements, findings, and presentation trees. Python and TypeScript are peer
implementations of this specification. Neither implementation is the specification.

The key words **MUST**, **MUST NOT**, **SHOULD**, **SHOULD NOT**, and **MAY** describe normative
requirements.

Environment discovery, credentials, business ID resolution, and delivery of evidence bundles belong
to the host. A Trace Harness starts from raw span documents, normalized spans, or a host-configured
Source through the optional [managed loading contract](trace-loading.md). Source adapters own backend
reads; the loading runtime owns scheduling, cache reuse and resource bounds.

In the quality-harness kernel vocabulary, an assembled `Node` is an Observation and
`trace_id + node_id` identifies a node-grain Unit. A nodes/corpus collection is the reusable
Dataset; each EvaluationRun records the selected detector and gate configuration; diagnosis fills
a run-scoped Worksheet with Findings returned by detection. A trace- or cohort-grain analysis MUST use a distinct Unit
grain rather than mixing row meanings. These semantic mappings do not require peer
implementations to share a Worksheet class or storage layout.

## 2. Pipeline

One configured harness executes these stages in order:

```text
raw spans -> normalize -> assemble (build -> transform requested facts -> project brief)
                              -> measure -> diagnose -> render
                              -> transform requested facts -> render
                              -> NodeTreeExtractor -> SessionView observations -> render
```

1. `normalize` maps backend-specific documents to `NormSpan` without assigning semantic kinds.
2. `assemble` applies ordered `KindSpec` values, fuses spans into logical nodes and creates parent
   edges. `KindSpec.build` owns raw protocol extraction. `FactTransform` computes additional
   standardized facts from modeled nodes and relationships before brief projection.
3. `measure` runs each configured measurer **once per trace**, producing independent descriptive
   results. It MUST NOT mutate node facts or imply a diagnostic judgment.
4. `diagnose` emits Findings. Physical errors and per-kind rules precede post-order scoped
   detectors. Both rules and detectors receive `(node, analysis_context)`. The context exposes
   the original trace, current Measurements and previously emitted Findings. Only the diagnosis
   engine appends Findings. Analysis results and caches MUST be isolated between runs.
5. `render` consumes prepared node facts, Measurements and Findings. It MUST
   NOT execute measurers, detectors or transforms. Facets declare presentation intent;
   the harness owns traversal, display-tree construction and serialization. Perspective and
   layout remain orthogonal, and synthetic presentation groups MUST NOT become call observations.
6. A consumer MAY request additional facts such as curl text or messages through `transform`.
   These are ordinary named facts and MUST be materialized into `node.facts` before rendering.
   Transform computation MUST NOT execute remote requests or interpret raw protocols.
7. `session_view_extractor` MAY read the complete trace, apply framework-specific correlation and
   emit SessionView observations. The harness validates and renders the result.
8. A probe MAY write evidence only when explicitly enabled at the call site. Import, construction,
   assembly, measurement, ordinary diagnosis, inspection and rendering MUST NOT write evidence.

`analyze` composes `measure → diagnose` and returns an analysis context. Measurement MUST also
be usable without diagnosis. Repeated analyses of the same trace MUST NOT append to earlier runs.

Only `assemble` may create or change logical node parent edges. Later stages MUST be
structure-preserving. A coarse perspective MAY replace an uninteresting display path with a
synthetic context connector, but it MUST retain the represented node IDs and MUST NOT rewrite
`Node.parent_node_id`.

## 3. Analysis IR

The canonical JSON projection is `trace-harness/analysis@4`, defined by
[`analysis.schema.json`](../schema/trace/v4/analysis.schema.json).

- `NormSpan` is one normalized physical span and retains raw data for provenance.
- `Node` is the node-grain Unit Observation: one logical operation backed by one or more physical spans.
- `facts` contains standardized JSON-compatible observations produced by build and fact transformation.
- `Measurement` describes a computed quantity with identity, scope, anchor, units, dimensions,
  values and evidence selection. It carries no severity or verdict.
- `measurements` stores specs, a shared call source index and results attached to trace or node owners.
  Every result carries `measured`, `not_applicable` or `error`; unmeasured results MUST have empty
  values, and failures MUST NOT be represented as zero.
- `Finding` is the diagnostic output of detection attached to a node, trace, or cohort. A finding is not a verdict.
- `brief` is the baked, language-neutral field projection used by renderers.
- `value` is a business-selected string for node search, defaulting to `""`.
  `KindSpec.value(primary, satellites)` computes it during assembly; consumers search this
  string without interpreting span attributes or concatenating child values. Specs MUST declare
  required attributes in `structure_fields` so managed loading produces the same value.
  The built-in HTTP spec uses only `url.full`, then `http.url`, then `url.path`; absent URLs
  produce an empty value. Snapshots preserve it; older snapshots without it load as `""`.
  Interactive Node Tree search MUST match only this value (case-insensitive literal substring).
  It highlights matches, expands their ancestor paths, and provides previous/next navigation.
  Empty queries clear highlights; virtual groups and the separate Session view are not searchable.

Implementations MUST order nodes by `(start_ms, node_id)` and findings by
`(scope, ref, source, severity, note)` when producing the canonical JSON projection. Runtime
collections do not otherwise need to use this order.

### Fact transformation

`FactTransform(produces, applies, compute)` transforms existing facts into new named facts.
The same contract handles `HTTP statuses → http_status` and `request → curl`. Transform types
MUST NOT classify outputs as facts versus details, or declare eager/lazy/bake scheduling flags.
`KindSpec.build` owns protocol extraction; the transform context exposes modeled relationships
and `get(node, name)` for fact dependencies, with no raw span access.

Consumers select the output names they need. `KindSpec.project_requires` requests facts before
brief projection. Hosts use `harness.transform(node, trace, *names)` for selected node facts or
`transform_all(trace, *names)` before analysis/rendering (TypeScript: `transformAll`). Merely
registering a transform MUST NOT run it. Renderers MUST NOT initiate transformations.

One assembled trace owns its `TransformContext`. Dependencies are memoized across requests in
that trace, including all outputs of one producer and omitted outputs. Contexts MUST NOT share
node caches between traces. Topology and structural facts are immutable after construction. Managed loading may prepare declared
detail facts before explicit transformation; unrelated base facts remain immutable. Cycles, undeclared outputs, multiple applicable
producers of a name and collisions with base facts MUST fail explicitly. A materialization
batch commits all dependency outputs atomically; failure MUST leave neither partial facts nor
cached partial computations, so a later request can retry.

`http_status` and `curl` are facts; `self_ms` is a Measurement. Persisted facts remain renderable
without transforms or raw spans. Long strings and structured values MAY use expandable fact
presentation; display policy does not alter their role as facts.

### Measurement ownership, kinds and evidence

`Measurer → Measurement` describes observed behavior under an explicit calculation convention.
It does not change observations or judge quality. `Detector → Finding` applies a selected rule or
expectation; detectors may consume observations and prepared Measurements. Changing a threshold
changes Findings, not the measurements from the same observations and calculation convention.

A MeasurementSpec declares `kind`, `scope` (`trace` or `node`), units, dimensions and description.
A Measurement has `kind`, `node_id` (null for the containing trace), status, values, evidence and error.
The containing analysis identifies the trace. `measurements.trace` holds trace results;
`measurements.nodes[node_id]` holds results attached to that node, separately from reusable raw facts.
Each kind has at most one result per owner. The measurement kind is distinct from the call/node kind.
Failed and not-applicable results have no numeric values; measured zero remains a real result.

- `self_ms` belongs to a node: duration minus the union of direct-child intervals clipped to that node.
- `calls_until_node_end` also belongs to a node. Its evidence window begins at the earliest observed
  trace start and ends at that node's end; ownership does not restrict the input to its subtree.
  It counts calls starting at or before the cutoff, clipping in-flight calls. A call starting at the
  cutoff counts once with zero elapsed duration. Results are dimensioned by `call_kind`.
- Build one shared call index and sweep prefix events by call kind. Direct HTTP pairs count once
  using caller timing and retain both span references. Residual service and display groups are excluded.
- `call_breakdown` is prepared explicitly for requested nodes from saved prefix evidence. Its values
  contain the window, clipped calls and operation groups (call kind, caller service, target, operation),
  including count, total, average and maximum. It retains source IDs and original intervals. Preparation
  must finish before building a View; no renderer performs this calculation.
- Nested and parallel durations and kind coverage overlap. Neither sum nor coverage is a causal
  or exclusive wall-clock contribution. The window is observed time, not a claim of complete capture.

Analysis schema `trace-harness/analysis@4` persists Measurements and optionally prepared SessionViews.
Reload never invokes measurers, extractors or detectors. Derivations remain available offline.

### Views and rendering

A View selects and organizes already-prepared trace/node data. It owns no source reads, extraction,
measurement or diagnosis. `NodeTree` is the structural index (`TraceContext.tree()`), not a View.

`buildView(analysis, request)` (Python: `build_view`) accepts:

- Trace: `{scope: "trace", view: "default" | "agent"}`; default organizes the node tree using facets;
  agent uses prepared SessionViews. Missing IR is `not_available`, never a guessed semantic tree.
- Node: `{scope: "node", nodeId, view: "default" | "measurements" | "timeline"}`. Default shows basic
  facts, details and span evidence. Measurements selects the node's measurements and operation groups;
  timeline selects prepared clipped calls. Unknown nodes are errors. Node queries ignore report filters.
- `offset` and `limit` page selected rows/groups/calls. Total and continuation offset are explicit.
  A page retains original display parent/depth and source node/span IDs even if the parent is off-page.

`render(view, {format: "html" | "text" | "json"})` returns a string. Python uses `render(view, format=...)`.
All formats consume the same format-neutral View. JSON directly serializes it; a parsed JSON View is
renderable without its analysis context. Internal format-specific renderers are not public entrypoints.
Views carry only the selected subject and focus. For HTML, `render([defaultView, agentView], {format: "html"})`
(Python: `render([default_view, agent_view], format="html")`) composes already-built trace views on one
page, with adjacent perspective buttons. Input order determines button order and the initially active
view. The list must be nonempty, contain only trace views of the same trace, and have distinct view
names. Lists are invalid for text/JSON; those formats continue to serialize one selected View.
Composition does not re-extract data. Trace/node metadata and measurement ownership are preserved.
Report visibility changes presentation only. A yellow measurement button does not grant or deny access
to measurements and does not trigger computation.


## 4. Agent Session observations

Agent semantics use Agent Ledger's `observation.SessionView` (`agent-ledger/session-view@1`)
directly. Trace MUST NOT maintain a parallel Run/Turn/call model. Domain extensions contribute
`NodeTreeExtractor<SessionView[]>` through `session_view_extractor` / `sessionViewExtractor`.
Python returns a tuple; TypeScript returns an array. Each Session reference MUST appear once in
one extraction; the extractor groups its source-owned facts and establishes Session/turn identity.

SessionView covers task-oriented and continuous loops. A ToolCall MAY reference other Sessions;
renderers with those snapshots can expand them at the call site, preserving independent identities.
Unavailable or cyclic references MUST remain visible without fetching or unbounded recursion.
Operation groups items only; this contract does not add Session references to it. Following one
business Unit through several continuous Sessions is outside this model and reserved for a future
Timeline. A Session reference does not specify the execution slice belonging to a particular Unit.

Trace uses shared Observation validation. In addition, local `trace-node` SourceRef IDs MUST exist
in the source tree. A missing URI means local; `trace:<trace_id>` explicitly identifies ownership.
Evidence for other trace URIs MUST NOT bind to current nodes by ID coincidence. Parent-child grouping
MUST NOT introduce a temporal containment constraint absent from Observation.

Analysis snapshots persist shared SessionView values directly; renderers consume those prepared
values. Missing attribution stays in Trace Nodes; it MUST NOT cause fabricated Session identities.
Unprepared observations and a prepared empty collection MUST remain distinguishable on reload.
See [Session observations](../docs/domains/session.md) for producer and artifact contracts.

## 5. Scoped composition

`TraceHarness` is the state owner for one executable analysis configuration. It is reusable across
traces and MUST isolate its configuration from every other harness instance.

`TraceContributions` is the extension boundary used by a domain package or Plugin. It contains
these explicit extension slots:

| Slot | Consumed by | Ordering rule |
| --- | --- | --- |
| `specs` | assemble and per-kind diagnose | first matching spec wins |
| `transforms` | facts requested by projection, analysis or inspection | dependencies via pull/memo; conflicts fail |
| `measurers` | whole-trace measurement | each runs once; measurement kinds must be unique |
| `detectors` | diagnose | declaration order within each post-order node |
| `facets` | render | highest priority wins; declaration order breaks ties; an undefined perspective level falls through |
| `measurement_filter` | report rows only | first contributed predicate wins; absent means show all |
| `session_view_extractor` | SessionView observations extraction | first contributed extractor wins |

Built-in contributions are copied into each harness before consumer contributions. A contribution
MUST NOT be installed by relying on module import side effects. Implementations MUST NOT expose an
ambient mutable registry as a contribution mechanism.

A facet or SessionView extractor MUST NOT replace the renderer. A facet MUST NOT recurse through the
analysis tree itself. This keeps
cross-domain presentation policy in the harness while still allowing each domain to state which
nodes are primary, context, detail, summarized, grouped, or hidden. Findings remain renderer
inputs, so generic and domain detectors can affect emphasis without implementing presentation
code. The generic node-tree `agent` perspective remains a structure-preserving DisplayNode view;
it is not SessionView observations and MUST NOT substitute for framework turn semantics.

A Measurement filter receives `(node, measurement, trace)` and selects already computed report
rows. It MUST be pure and MUST NOT change analysis results, detector inputs, facts or topology.
An omitted filter displays all prepared measurements; filtering every row hides Measurements.
Selection applies to HTML and Markdown; persisted analysis retains complete measurements.
`visible_measurements` / `visibleMeasurements` exposes the same projection for host-owned reports.

Merging contributions preserves declaration order. It does not execute them.

## 6. Host and Plugin boundary

A host MAY receive `TraceContributions` from a Plugin and combine them with generic contributions.
The host remains responsible for data access and side effects.

- A deterministic offline host such as `doctor trace` SHOULD use specs, transforms, measurers, detectors,
  facets, and any contributed SessionView extractor, then emit IR or a report from the same scoped
  harness.
- An interactive investigation host MAY additionally request facts such as `curl` or
  `messages`.
- Evidence probes are host capabilities, not ambient Plugin contributions, and MUST be enabled at
  the call site.

## 7. Conformance

Shared fixtures live under [`conformance/trace`](../conformance/trace). Every implementation
SHOULD:

1. normalize the shared raw-span fixture;
2. run it through a scoped harness with the declared generic specs;
3. compare its canonical Analysis IR exactly with the shared expected JSON;
4. verify that transforms, measurers, detectors, and facets contributed to one harness do not
   affect another harness in the same process.

Implementations that expose SessionView observations SHOULD also run the shared SessionView conformance case and
compare its canonical JSON exactly.

Built-in millisecond measurements round non-negative values to three decimal places, ties upward.
Numeric JSON equality follows JSON number semantics; `8000` and `8000.0` are equivalent.

## HTTP response interaction

An HTTP analysis node keeps kind `http`, its operation name and its span references.
A response Content-Type supplies the normalized media type in `facts.content_type`
(lowercase, without parameters). A single JSON document gives `interaction=unary`.
Event streams (`text/event-stream`), NDJSON (`application/x-ndjson`), JSON sequences
(`application/json-seq`) and streaming JSON (`application/stream+json`) give `interaction=server_streaming`. Leave unsupported or
missing facts absent. Duration, method and chunked transfer alone establish no mode.
Request preferences can suppress latency warnings when the response is unknown.
They cannot establish a successful stream or override a JSON response.

Display rows and measured calls use `sse` for event streams, `stream` for other
confirmed streams and `http` otherwise. A paired request uses the caller interval
once, with the server response as fallback evidence. The observed duration may
overlap with other calls and need not include the whole response body. Never infer
time to first event from span duration. Integrations may supply explicit elapsed times
from request start as `http.response.time_to_headers_ms` and
`http.response.time_to_first_event_ms`. These optional Harness inputs map to
`time_to_headers_ms` and `time_to_first_event_ms` in node facts. Zero is valid.
Keep streams out of ordinary HTTP groups,
including when a model call would normally hide its HTTP children.

See `conformance/trace/cases/http-interactions.json` for shared examples.

## Ordinary HTTP diagnostics

The built-in `http_slow_request` and `http_serial_same_api` detectors operate on physical
HTTP request observations without domain contributions. They emit warning findings and
retain the source span IDs for inspection; a warning identifies an optimization candidate,
not a proven root cause.

- A single ordinary request warns above 200 ms (strictly greater). Direct client/server
  pairs count once; the longest observed duration is checked, without adding descendants.
- Consecutive non-overlapping calls by the same service under the same physical parent
  warn from two calls onward when method, destination and route match. A different API,
  streaming call or concurrent call interrupts the sequence. Query and body differences
  do not split an API, except the RPC `Action` query parameter. Server route templates
  take precedence when a paired server observation exists.
- Sequence wall-clock, request total and gaps use the caller's timestamps throughout.
  Server clock offsets cannot alter caller ordering or create artificial gaps.
- Confirmed streams, unresolved streaming hints, recognized model-call ancestry
  and model endpoints (`/chat/completions`, `/embeddings`, `/rerank`) exclude a request.
  An enclosing business request remains eligible. Missing streaming metadata is not
  evidence that a request is non-streaming; the warning requires contextual review.
- Each detector retains its ten largest requests/sequences and reports truncation.
  Findings contain route/destination and timing evidence, never request bodies or credentials.

Protocol extraction accepts standard HTTP method/URL/route/address attributes and
`http.request.body[.json]`, `http.request.headers`, `http.response.headers` when present.
Vendor-specific telemetry must be mapped by the consuming integration. Both implementations
consume `conformance/trace/cases/http-detectors.json`.

### HTTP sequence display

Generic HTTP specs retain recognized requests as individual nodes so a sequence can be
expanded to inspect each call. When supplied with `http_serial_same_api` findings, the
standard display renderer projects their members into collapsed `Group` rows with a warning
label, call count, wall-clock duration, HTTP total and gap. It reuses the finding's caller
span IDs and timing values; rendering does not rerun HTTP detection or sum server timings.

Only distinct, consecutive siblings (including roots) can form a group. Missing or fused
members, different modeled parents, intervening nodes or explicit facet groups/hide/summary
operations leave the existing layout intact. Original nodes, parent edges and findings
remain available. Without findings, no HTTP sequence groups are inferred.

Adjacent HTTP rows are then collected by caller service within the same modeled parent.
The service `Group` is expanded by default, with collapsed same-API groups and individual
calls inside it. Service changes or non-HTTP rows break the collection; separate physical
callers never become one API sequence. Nested groups use `Group.children` layout operations,
while `Group.nodes` keeps the original member identities for timing and inspection.


## Detector dependencies

An implementation supporting detector composition MUST accept definitions with an explicit
`id`, direct dependency IDs (`requires`), and a plain `detect(input, context)` handler. Runtime
function names and registration order MUST NOT define the identity or dependencies of explicit definitions.
This capability does not change node detector grain or require a separate composite type.

Before reading trace evidence, the executor MUST reject duplicate/empty IDs, unknown dependencies,
unknown selected IDs, and dependency cycles. Selection MUST expand transitive dependencies. Each definition
MUST execute at most once per execution unit: the same trace/node within one analysis, or the
same Dataset within one Run. All direct dependencies MUST finish before its handler starts.
One ID has one bound configuration in a Run. Re-evaluation MUST create independent results.

`context.result(id)` MUST access only declared direct dependencies and MUST NOT schedule execution.
It MUST expose execution success/failure, error details, and iterable structured Findings. Successful
empty output MUST remain distinguishable from failure, including failure after partial output. Business
coverage remains in the findings and MUST NOT be inferred from execution success alone. Consumers MAY
produce partial conclusions from failed dependencies, but MUST identify missing or failed evidence.
An ordinary detector failure MUST NOT prevent unrelated detectors from running.

A Run MUST persist selected and resolved detector identities, dependencies, execution status, and output
provenance. A detector's identity MUST be separate from a Finding's rule source. Failed execution MUST be
visible in Run status and the report even when no Finding was produced. Output storage MAY be streamed;
composition MUST NOT require all trees or findings to remain resident. Evidence caching and Run-local
execution deduplication have independent lifetimes.

Planning cases are in `conformance/trace/detector-dependencies.json`. Python implements this capability;
TypeScript does not yet implement this detector composition contract. The shared contract is independent of
Python decorators, TS function syntax, and either implementation's storage paths.

Node and Dataset execution MUST share the definition and dependency semantics; input/context pairs
are expressed through the generic Detector type. Dependencies MUST resolve in the same grain's registry and current unit;
cross-grain references MUST be rejected. Node execution MUST preserve post-order between nodes and
use dependency order within each node. Full single-trace analysis and explicit detector selection MUST
use the same invocation semantics. Failure status MUST survive analysis snapshots and Dataset reports.
Result access MUST be independent of whether output is in memory or persisted in files.


## Session observation export

`analysis@4.session_views` contains shared SessionView documents directly. Python `dump_analysis`
also writes a catalog and one file per Session. Source adapters establish identity; no intermediate
Agent IR or conversion API is involved. See [Session observations](../docs/domains/session.md).
