# Harness Common for Python

Standard-library contracts shared by the quality SDKs. Import public models and lifecycle
contracts from `harness_common`; concrete protocol clients live in `harness_toolbox`.

`await clients.get(provider)` borrows a shared client by configuration identity.
`await clients.create(provider)` creates a fresh client that the caller may dispose early. Dependencies acquired
through the provider's get-only view remain shared until root disposal, after their consumers have closed.
Root disposal is still an idempotent safety net for created clients. This supports short-lived protocol clients
borrowing longer-lived transports without introducing protocol or platform concepts into common.

## Upgrade to 0.6

Package-root exports such as `from harness_common import Service, ClientManager, Execution`
retain their identity and behavior. Internal modules are now grouped by responsibility:

| Previous module under `harness_common` | New module |
| --- | --- |
| `repository`, `component`, `product`, `forge`, `service`, `environment`, `host`, `workload`, `resource`, `deployment` | `system.<module>` |
| `client`, `datasource`, `context`, `fixture` | `access.<module>` |
| `artifact`, `experiment`, `operation`, `outcome`, `overlay`, `reducer`, `run`, `verdict` | `execution.<module>` |
| `execution` | `execution.execution` (`from harness_common.execution import Execution` also remains valid) |
| `llm` | `harness_toolbox.llm` |

`identity` and `report_kit` keep their existing paths. Replace old deep imports; no flat
compatibility modules are shipped. For example:

```python
from harness_common.execution.verdict import RunVerdict
from harness_common.execution.run import run_dir_for
```

Install `harness-toolbox[llm]>=0.6,<0.7` for `LLMClient`, `LLMConfig` and `ChatResult`.
The old `harness-common[llm]` extra is removed. The LLM re-exports from `eval_harness`
and the `eval_harness.llm` compatibility package are removed; import directly from
`harness_toolbox.llm`. Client request, timeout and retry behavior is unchanged.

Upgrade `harness-common` and `harness-toolbox` together to 0.6; `quality-harness>=0.5.0`
selects this compatible pair and the LLM extra. Publish common before toolbox, then
quality-harness, so every dependency is available when a downstream package is installed.

## PullRequest

`PullRequest` identifies a PR/MR by its target `Repository` and repository-local number.
State, branches, source repository, revisions and provider timestamps are optional facts.
See [the shared contract](../../../docs/common/system.md#pullrequest) for identity and unknown-state semantics.
Forge access and polling remain consumer/toolkit responsibilities.

## Component tools and Depot

Component optionally declares `tools` and one logical `depot`. `Tool` describes a development
tool and an optional declared version/constraint. `Depot.bins` groups `Bin` declarations with
repository-relative paths and `dependencies`, `output` or `cache` kinds. Metadata does not change
Component identity, prove physical existence or authorize deletion. Discovery, preparation,
usage protection and reclamation belong to consumers. See [the shared contract](../../../docs/common/system.md#component).

## System Graph

`Graph`, `Node` and `Relation` describe offline topology in one environment.
Service/operation nodes connect through `belongs_to` and `calls`; other kinds remain extensible.
Build validated snapshots, query dependencies and serialize them independently of metrics or tests.
See [the Graph contract and example](../../../docs/common/system.md#graph).

## Service and Operation identity

`Service` and `Operation` implement `Identity.id()`. Operations require
`service_name`: `Operation("ask", service_name=service.name)`. Use `service.id()` and
`operation.id()` for graph nodes; graph ID helpers are removed. Python Node/Relation
constructors require `NodeKind`/`RelationKind`, including explicit custom enum values.
See [Graph](../../../docs/common/system.md#graph) for scope and JSON loading.
