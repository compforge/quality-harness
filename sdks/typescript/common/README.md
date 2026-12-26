# Harness Common for TypeScript

Execution-neutral service topology, client lifecycle, environment context and datasource contracts, shared by harnesses and toolbox clients.
No database drivers, Kubernetes adapters, Doctor concepts or business configuration live here.

```typescript
import { ClientManager, type DataSource } from "@compforge/harness-common";

const clients = new ClientManager();
try {
  const client = await clients.get(source); // source implements DataSource<Client>
  // Borrow the initialized client; the root execution owns cleanup.
} finally {
  await clients.dispose();
}
```

A `LogDataSource<Target>` supplies a `LogClient<Target>`. Each capture streams records to its own
consumer and returns a final coverage status. The backend defines its target type. Missing timestamps
remain unknown. See the [Toolbox log example](../toolbox/README.md#log-sources).

A ClientProvider clientKey identifies the complete configuration and access policy. Equal keys share client
initialization, not query results. Use clientKey to hash configuration without exposing credentials.
ServiceDataSource associates a shared Service (or a consumer extension) with a source without changing its key.
DataSource extends ClientProvider with data-access semantics; accessible concrete environments implement
ClientProvider directly. Both use the same manager. EnvironmentContext binds an Environment (or a consumer
extension), a get-only client view and monotonic deadlineMs (performance.now()).
It needs no fixture and owns neither disposal nor cancellation; forward remainingMs into operations.
Providers receive a get-only ClientManager view and the root AbortSignal. Acquire dependencies through that
view during initialize, so concurrent consumers share them and dispose before their dependencies.
Dependency graphs must be acyclic. A failed initialization permits retry only after successful cleanup;
failed cleanup poisons that key and is reported again when the root manager is disposed.

Use `clients.create({ createClient })` for a fresh caller-owned client. The caller may dispose it as soon as its work
finishes; dependencies acquired through `get` remain available to other clients until root disposal. The root also
disposes created clients as an idempotent safety net. Use `get` when callers should share the client itself; borrowers
must not dispose those shared instances. Neither API constructs anything before it is called.

`FileDataSource` declares a nonempty group of distinct `paths` that can be acquired together.
`FileClient.read` obtains the whole group once and returns one `FileReadResult` per declared path,
in order: `{ path, status: "ok", bytes }` or `{ path, status: "error", error }`. Empty files succeed;
missing and oversized files keep independent errors without discarding successful siblings.

Callers specify `maxBytes` per file, `maxTotalBytes` for all retained bytes (including in-progress
files), `timeoutMs` for the complete operation including queueing, and optional cancellation.
Cancellation, total-budget exhaustion, the group deadline and transport/protocol failures reject
the whole operation. Every read observes fresh bytes; a co-acquisition group is not an atomic
filesystem snapshot. Parsing, configuration precedence and persistence belong to consumers.
Platform implementations live in `@compforge/harness-toolbox/file`.

Version 0.5.4 replaces the single `path` and byte-only return value; single-file consumers declare
`paths: [path]` and consume the sole per-file result. There is no implicit legacy adapter.

Service identifies a Component's runtime presence in an Environment. A Component belongs to a Repository
on a Forge. Product is a separate business identity; consumers own its many-to-many associations
with Components. Repository discovery and directory ownership remain consumer responsibilities.
A Service explicitly declares zero or more Workloads. Consumers extend Service with business
capabilities, without duplicating these identities. For example:

```typescript
import {
  Repository, conceptToMarkdown, knowledgeToMarkdown, stepToMarkdown, workflowToMarkdown,
  Service,
} from "@compforge/harness-common";

const service = new Service({
  name: "chat",
  knowledge: {
    markdown() { return knowledgeToMarkdown(this); },
    concepts: [{ id: "conversation", name: "Conversation", description: "Contains Messages; each Message may have multiple execution Attempts.",
      markdown() { return conceptToMarkdown(this); } }],
    workflows: [{ markdown() { return workflowToMarkdown(this); }, id: "reply", title: "Reply", summary: "Accept and answer a message.", steps: [
      { id: "execute", title: "Execute", description: "Execute an attempt and persist its response.",
        markdown() { return stepToMarkdown(this); } },
    ] }],
  },
  upstream: ["gateway"],
  component: {
    name: "api",
    repository: new Repository({ forge: { name: "github" }, path: "example/app" }),
  },
  environment: { name: "test" },
  workloads: [{
    name: "web", platform: "kubernetes",
    location: { kind: "resource", resource_kind: "Deployment", name: "api-server" },
  }],
});
```

A Repository implements Identity. Its `id()` returns `forge.name/path` and is independent of
`forkedFrom`. Use `new Repository(snapshot)` to restore an instance from its JSON fields.

Service and Product accept an optional description for a short introduction, and structured
`knowledge` for concepts, workflows, articles and dictionaries. Service knowledge covers its own
responsibilities, while Product knowledge covers end-to-end flows. Consumers maintain this offline
metadata; it does not change identity, execute a workflow or prove runtime state.

Service `upstream` lists the canonical names of Services that call it, resolved in the consumer's
catalog. Omission means the relationship is undeclared; `[]` declares no upstream callers.
This describes architecture; runtime traces determine which calls actually occurred.

Environment carries identity and an optional local/SSH Host declaration, not a connection. HostEnvironment
describes a target running directly on that host. Concrete accessible environments, such as toolbox's
KubernetesEnvironment, additionally implement ClientProvider. A Host declaration alone does not add SSH
support to a client. Service<E> and EnvironmentContext<E> preserve the concrete environment's access type.

Workload describes a logical runtime carrier and its resource, Kubernetes Service or labels location.
WorkloadInstance records an observed Pod incarnation with environment and UID identity.
These contracts perform no discovery or I/O; callers resolve declarations in their selected environment.
Container selection affects access routing, not Pod identity. See [the shared model](../../../docs/runtime.md#workload).

Python's corresponding package is sdks/python/common (harness-common). Languages keep idiomatic APIs
and independently versioned packages; they need not implement every model in lockstep.

Development: bun install, make lint, make test. Published artifacts are Node-compatible ESM and declarations.

## Structured knowledge

Product and Service accept an optional `knowledge` declaration. `Knowledge` groups
`Concept`, `Workflow` (with parent-scoped `Step` records), `Article` (with `Section`
records), and typed `Dictionary<Entry>` collections. All eight content interfaces extend
`Markdown`, whose `markdown(): string` method returns an I/O-free representation.
Declarations remain ordinary objects; methods can delegate to the shared converters below.
`KnowledgeSource` describes provenance and does not carry this rendering contract.

JSON preserves the content fields, but not methods. Consumers own source validation,
method restoration, distribution and version selection. Parsing JSON or asserting a type
does not create a callable Knowledge object; restore methods on each content object before
exposing it through these interfaces.

IDs are unique per kind within the owner, and per child collection within its parent.
Step `parentId` expresses inclusion; sibling order follows the array even when a parent
appears after its child. `validateKnowledge` rejects duplicate/empty IDs, unknown parents
and parent cycles before references are exposed. Dictionary entry IDs are unique, while
names and domain keys such as error codes may repeat. `source.version` describes the
published definitions independently of a containing distribution's version.

`knowledge.ts` also provides deterministic, I/O-free Markdown projections:
`knowledgeToMarkdown`, `conceptToMarkdown`, `workflowToMarkdown`, `stepToMarkdown`, `articleToMarkdown`,
`sectionToMarkdown`, `dictionaryToMarkdown` and `entryToMarkdown`.
Dictionary entries retain their typed domain fields; implement `Entry.markdown()` to
include these fields. The shared `entryToMarkdown` uses name, description and aliases.
Generated headings and ordered steps use compact spacing; authored paragraphs and code
blocks retain their content. Terminal presentation, exact lookup, search, source loading
and vector indexes belong to consumers.

## Upgrade to 0.4

Move the removed Product/Service `concepts` and `workflows` string fields into
`knowledge.concepts` and `knowledge.workflows`. Use Concept records for domain objects
and Workflow/Step records for business processes. Knowledge remains optional.

## Upgrade to 0.5

Implement `markdown()` on Knowledge and each contained Concept, Workflow, Step, Article,
Section, Dictionary and Entry. For example:

```typescript
import { conceptToMarkdown, type Concept } from "@compforge/harness-common";

const concept: Concept = {
  id: "carrier",
  name: "Carrier",
  description: "Infrastructure capacity.",
  markdown() { return conceptToMarkdown(this); },
};

console.log(concept.markdown());
```

Existing `...ToMarkdown` functions remain available as shared implementations. Each
parent calls its children's `markdown()` methods: Knowledge groups concepts, workflows,
articles and dictionaries; Article renders Sections; Dictionary renders Entries; Workflow
numbers and indents Steps according to `parentId`. Parents preserve child output instead
of rebuilding it from the child's fields. Helpers never call the receiver's own method,
so `markdown() { return knowledgeToMarkdown(this); }` does not recurse.

Default headings follow the composition tree: Knowledge categories use level 1; Concepts,
Workflows, Articles and Dictionaries use level 2; Sections and Entries use level 3.
Steps return a bold title and body, with numbering supplied by Workflow. Standalone output
uses the same format. Custom methods own their heading choices; parents do not rewrite
headings or code blocks in child output.

Move `KnowledgeMarkdownOptions.renderEntry` or `dictionaryToMarkdown` renderer callbacks
into each Entry's `markdown()` method. These callback arguments are removed in 0.5; a
custom Entry now renders consistently when shown alone or through its Dictionary and Knowledge.

## Resource inventory

`Resource` declares a collection held by a running Service; `ServiceResource` records manages/uses
relationships without duplicating identity. `ResourceSnapshot` retains typed instances, unit-bearing
measurements, independently known totals and complete/partial/unavailable coverage. Discovery and
rendering remain consumer-owned. See [the shared contract](../../../docs/runtime.md#resource).

## PullRequest

`PullRequest` identifies a PR/MR by its target `Repository` and repository-local number.
State, branches, source repository, revisions and provider timestamps are optional facts.
See [the shared contract](../../../docs/system.md#pullrequest) for identity and unknown-state semantics.
Forge access and polling remain consumer/toolkit responsibilities.

## Portable values

`Value`, `ValueCodec`, `Summary`, and JSON normalization are producer-owned data contracts.
Use `serializeValue` to preserve immutable JSON and reading hints, and `deserializeValue`
with an explicit matching codec to restore runtime behavior. Encoding and decoding are pure.
Doctor and its Plugins import these contracts directly from `@compforge/harness-common`;
Observation identity, evidence and rendering remain with their consumers.

## Component tools and Depot

Component optionally declares `tools` and one logical `depot`. `Tool` describes a development
tool and an optional declared version/constraint. `Depot.bins` groups `Bin` declarations with
repository-relative paths and `dependencies`, `output` or `cache` kinds. Metadata does not change
Component identity, prove physical existence or authorize deletion. Discovery, preparation,
usage protection and reclamation belong to consumers. See [the shared contract](../../../docs/system.md#component).

## Endpoint

`Endpoint` describes a network access address: optional lowercase `scheme`, `host`, explicit
`port`, and optional `secure`. It is independent of the Service, DataSource or resource behind
that address. IPv6 hosts are unbracketed. Credentials, paths, query parameters, execution
adapters and timeouts are not part of this contract.

Optional `id` and `description` identify and describe the dependency within its consumer.
Optional `workload` carries the complete consumer `Workload` declaration from which the address
is accessed and probed, including platform, location, namespace and container. Consumers resolve
instances directly from this declaration without looking up a name in a Service catalog. A declaration
does not discover instances or grant access. Protocol probing can consume the address fields alone.

`secure: true` requires encrypted transport; the protocol determines whether it uses direct
TLS or protocol-specific negotiation. Omission makes no encryption requirement. HTTPS/WSS/TLS
endpoints require `secure: true`. This declaration does not assert connectivity, trust-policy
approval or authorization. Toolbox owns URL projection, validation and network probing.

## System Graph

`Graph`, `Node` and `Relation` describe offline topology in one environment.
Service/operation nodes connect through `belongs_to` and `calls`; other kinds remain extensible.
Build validated snapshots, query dependencies and serialize them independently of metrics or tests.
See [the Graph contract and example](../../../docs/system.md#graph).

## Service and Operation identity

`Service`, `Operation`, and `HttpOperation` are concrete classes implementing `Identity`.
Use `new Service({ name, component, environment, workloads })` and
`new Operation({ name, serviceName })`; derive graph node IDs with `.id()`.
Restore declarations from JSON through these constructors. Service names are unique
within an environment's catalog; operation IDs include the owning service name.
The previous graph ID helpers are removed. See [Graph](../../../docs/system.md#graph).
