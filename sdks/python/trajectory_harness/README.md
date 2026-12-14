# trajectory_harness

Consume standard ATIF v2.0 agent trajectories, adapt other recordings to ATIF, derive
measurements, discover patterns, verify criteria, aggregate dataset-level metrics, and render
comparable reports.

Recorded execution facts support two paths: Job/Session/Prompt views make the process visible to
people for observation and supervision; Good/Fast/Cheap evaluation selects optimization candidates
for diagnosis, an authorized change and controlled re-evaluation on new executions. Low scores are
one selection method, not a diagnosis. The trajectory skill provides overall guidance, this SDK
provides engineering mechanisms, and projects such as CCR provide domain criteria and practice.

The Python SDK reads consolidated [ATIF v2.0 draft](https://github.com/harbor-framework/harbor/blob/main/rfcs/0004-trajectory-format-v2.md)
`trajectories` NDJSON. Export framework data through Agent Ledger or supply a consolidated file.
Re-export legacy v1 inputs and schema 4 datasets. Raw `events` require consolidation upstream.
A file may contain multiple trajectories. Session membership comes from explicit envelope IDs.

`Trajectory` is the normalized execution fact. `Measurements` is deterministic data derived
from that trajectory. Together they are the inputs to `Detector` (discovery and data mining)
and `Verifier` (checking an explicit criterion). Both component types declare two independent
dimensions: `category="cost" | "effect"` and `rule_type="hard" | "soft"`.

ATIF Trajectory is the standardized fact and evaluation input; SessionView is an observation
read model projected from it, and TUI/Web render that view. Multiple trajectory documents can
contribute to one explicitly attributed Session. The complementary views follow different subjects:
actual request messages → Prompt View; loop execution → ATIF Trajectory → SessionView;
business work across loops and operations → JobView. SessionView may also come directly from other
recordings; it does not replace ATIF storage. Scores remain separate, with trajectory/step evidence.
See [facts and views](../../../docs/trajectory.md#事实来源与视图投影) for identities and boundaries.

Native trajectory input is standard ATIF:

```python
from trajectory_harness import ATIFJsonLoader

trajectories = ATIFJsonLoader().load("session.atif.jsonl")
```

Each item exposes `trajectory_id`, optional `session_id`, trajectory metadata under
`.trajectory` and ordered `.steps`. Use `atif_lines(trajectories)` to stream one document back to disk.

```python
from datetime import datetime, timezone

from trajectory_harness import (
    CacheRetentionBloatDetector,
    ContextUsageMeasurer,
    ExecutionSuccessVerifier,
    MeasurementThresholdVerifier,
    ModelUsageMeasurer,
    OTelJsonLoader,
    OversizedToolObservationDetector,
    PostCompactRefetchDetector,
    RepeatedToolCallDetector,
    RepeatedToolObservationDetector,
    TextRepetitionDetector,
    ToolCallLoopDetector,
    RetryUsageMeasurer,
    RetryLoopDetector,
    ShortDecisionChurnDetector,
    ToolUsageMeasurer,
    TrajectoryAnalysisRun,
    UnchangedToolRetryDetector,
    aggregate_metrics,
    detect,
    verify,
    measure,
    write_report_html,
)

detectors = (
    RepeatedToolCallDetector(),
    RepeatedToolObservationDetector(),
    TextRepetitionDetector(),
    ToolCallLoopDetector(),
    RetryLoopDetector(),
    PostCompactRefetchDetector(),
    UnchangedToolRetryDetector(),
    OversizedToolObservationDetector(),
    ShortDecisionChurnDetector(),
    CacheRetentionBloatDetector(),
)
verifiers = (
    ExecutionSuccessVerifier(),
    MeasurementThresholdVerifier(
        verifier_id="review_model_token_budget_v1",
        title="Review model token budget",
        measurer_id="model_usage",
        measurement="total_tokens",
        threshold=100_000,
        owner="review-agent",
    ),
)
measurers = (
    ModelUsageMeasurer(),
    ToolUsageMeasurer(),
    ContextUsageMeasurer(),
    RetryUsageMeasurer(),
)
trajectories = OTelJsonLoader().load("trace.json")
measurement_cells = tuple(measure(item, measurers) for item in trajectories)
measurement_inputs = tuple(cell.results for cell in measurement_cells)
run = TrajectoryAnalysisRun(
    run_id="analysis-001",
    created_at=datetime.now(timezone.utc),
    dataset_id="reviews",
    dataset_version="2026-W34",
    trajectory_ids=tuple(item.trajectory_id for item in trajectories),
    trajectory_targets=tuple((item.trajectory_id, "") for item in trajectories),
    detections=tuple(
        detect(item, detectors, measurements=derived)
        for item, derived in zip(trajectories, measurement_inputs)
    ),
    detector_specs=tuple(detector.spec for detector in detectors),
    verifications=tuple(
        verify(item, verifiers, measurements=derived)
        for item, derived in zip(trajectories, measurement_inputs)
    ),
    verifier_specs=tuple(verifier.spec for verifier in verifiers),
    measurements=measurement_cells,
    measurer_specs=tuple(measurer.spec for measurer in measurers),
)

print([metric.to_dict() for metric in aggregate_metrics(run)])
write_report_html("trajectory-report.html", [run])
```

## Observe smells

A `Smell` describes an observable pattern and gives counterexamples. Select detectors explicitly.
For example, `RepeatedToolCallDetector` matches identical arguments, `ToolCallLoopDetector` finds
repeating batches, and `RepeatedToolObservationDetector` flags changed arguments with identical
text results. `TextRepetitionDetector` scans individual agent text parts for repeated fragments.
See [detection boundaries](../../../docs/trajectory.md#trajectory-smells) before interpreting a match.

```python
from trajectory_harness import Smell, DetectorSpec
from trajectory_harness.smells import TEXT_REPETITION

missing_check = Smell(
    code="patch.missing_check",
    description="A patch is delivered without a recorded regression check.",
    counterexamples=("The task requested a draft patch only.",),
)
audit = DetectorSpec(
    detector_id="patch_review",
    title="Patch review",
    description="Inspect patch delivery.",
    category="effect",
    rule_type="soft",
    smells=(missing_check, TEXT_REPETITION),
)
```

A Detector derives findings from observations. In this SDK it inspects a trajectory and
available measurements. The optional `spec.smells` catalog describes known patterns for readers.
For example, an audit can report both `text_repetition` and a missing usage record. Both findings
retain their own codes and evidence even when only the first has a smell description. The runner
aggregates all findings independently of the catalog. The project decides how to judge them.

## Repeatable analysis

For a repeatable source-to-report workflow, provide three focused components and compose them
with the one-click facade:

```python
from trajectory_harness import (
    TrajectoryDataset,
    TrajectoryDatasetBuilder,
    TrajectoryAnalysisRunner,
    TrajectoryHarness,
    TrajectoryReportBuilder,
)


class ReviewDatasetBuilder(TrajectoryDatasetBuilder):
    def assemble(self, recordings, trajectories, query):
        return TrajectoryDataset(
            dataset_id="reviews",
            version="2026-W34",
            trajectories=tuple(trajectories),
            annotations=join_review_labels(recordings, trajectories),
        )


class ReviewRunner(TrajectoryAnalysisRunner):
    def target_for(self, trajectory, dataset):
        from trajectory_harness.model import trajectory_metadata

        return str(trajectory_metadata(trajectory).get("review_stage", ""))


class ReviewReport(TrajectoryReportBuilder):
    report_title = "Weekly review trajectories"


harness = TrajectoryHarness(
    builder=ReviewDatasetBuilder(source=review_source, loader=review_loader),
    runner=ReviewRunner(
        detectors=review_detectors,
        verifiers=review_verifiers,
        measurers=review_measurers,
    ),
    reporter=ReviewReport(),
)
result = harness.run("runs", scope="reviews", run_id="2026-W34")

# Prior run directories are read only while rendering trends.
harness.run(
    "runs",
    scope="reviews",
    run_id="2026-W35",
    history_dirs=["runs/reviews/2026-W34"],
)

# Rebuild report.html from the indexed ATIF files, dataset.json and run.json without source or plugins.
ReviewReport().rerender(result.run_dir)
```

`TrajectoryDatasetBuilder` owns selection/fetch/load isolation and lets the domain assemble
labels into `TrajectoryAnnotation.annotation`. `TrajectoryAnalysisRunner` owns detector,
verifier, measurer, and metric execution over that fixed dataset. `TrajectoryReportBuilder` owns the
canonical report and accepts domain `Section` values. Source-specific queries, labels, and
business concepts remain in those domain components; `TrajectoryHarness` only composes them.

The processing boundary is:

```text
Source
  -> RecordingRef / Recording
  -> TrajectoryLoader
  -> TrajectoryDataset (trajectories + annotations)
  -> Measurements (deterministically derived from Trajectory)
  -> Trajectory + Measurements
       -> Detector -> DetectionResult (findings)
       -> Verifier -> VerificationResult (verdict and/or score)
  -> TrajectoryAnalysisRun (Worksheet results + target/category dimensions)
  -> Metric
  -> Report / HTML
```

Source implementations discover lightweight `RecordingRef` values and fetch raw `Recording`
text. Loaders own format parsing and can consume either files with `load` or fetched content with
`loads`; dataset builders attach labels separately instead of coupling annotations to storage.

`ATIFJsonLoader` validates the header, path IDs, step ordering and Delta prefixes.
`OTelJsonLoader` maps OTLP JSON, Tempo exports and flat spans into ATIF content, actions and metrics.
Adapters preserve additional facts in namespaced extensions. Harness recording provenance lives in
`extensions["org.compforge.quality-harness"]`. Each action owns its arguments and result.
Branch lineage uses `parent_trajectory_id`. The reader preserves media references without fetching them.

Recurring LLM failures use the shared `llm_failure(phase, error_type)` constructor;
`llm_timeout(phase)` narrows timeouts to observed boundaries such as `connect`,
`first_chunk`, or `inter_chunk`. Use `request` when a non-streaming source exposes only
an overall deadline. Common error types include `timeout`, `rate_limit`, `client_error`,
`server_error`, `network_error`, `invalid_response`, and `unknown`. Loaders still own
source-specific parsing and may use open strings for domain-specific tool, agent, and
workflow failures.

Common detectors and verifiers ship with the Harness. Detectors discover patterns and produce
Findings without a verdict; Verifiers check explicit criteria and produce a verdict and/or score.
Either may analyze cost or effect, and either may be implemented as a hard deterministic rule or
a soft model-based rule. Measurers are the implementation mechanism that derives factual
per-trajectory Measurements before Detector and Verifier execution. `aggregate_metrics` turns
execution facts, failures, detections, verifications, and
measurements into dataset-level metrics. It does
not manufacture a weighted overall score.

`ModelUsageMeasurer` reports model-call count, usage coverage, input/output/cache tokens, per-call
input/output-token distributions, and the share of covered calls below 500 output tokens.
`ToolUsageMeasurer` reports executed calls, failures, duration, result-byte total/average/peak and
coverage, and observed concurrency. `ContextUsageMeasurer` reports input-token growth ratio and
compact-boundary deltas. `RetryUsageMeasurer` reports failed calls, same-tool retry coverage,
argument changes, and recovery. Higher usage may be necessary for a harder task or may be waste;
the Harness does not judge that without an effect contract. Dataset aggregations retain both totals
and normalized `mean`/`p50`/`p95` values.
Optimization patterns are findings, not execution failures, verifier verdicts, or raw
measurements. For example, exact repeated tool calls produce a `Finding`. The finding records an
interpreted problem pattern and evidence separately from hypotheses such as missing batching,
unclear tool guidance, or an ineffective repeat-call stopping strategy. Retry loops, unchanged
same-tool retries, exact post-compact refetches, oversized tool observations, short-decision churn,
and large growing contexts are also common Findings. `cache_retention_bloat` requires high cache
reuse together with large and growing context: the goal is reasonable cache behavior, not the
highest possible cache-hit ratio. Whether any retry, refresh, output, or retained context was
necessary remains a domain or experiment question.
Detector findings and Verifier verdicts remain separate from runtime `Failure`: a domain rule may return
`verdict="fail"`, while `status="error"` is reserved for a verifier that could not run.

The common detector catalog grows around reusable findings from the three parts of an agent
loop: system prompt behavior, tool-set use, and loop mechanisms such as context and stopping.
This mapping is diagnostic rather than causal: one finding may point to several design surfaces,
while business-specific contracts and cross-loop pipeline judgments remain domain verifiers.
The HTML report keeps low-cardinality failure metrics and lists the affected trajectory IDs,
so consumers can correlate failures with case attributes without turning case IDs into metric
dimensions.

ATIF owns the trajectory format. The Harness owns derived measurements, reusable structural rules,
and execution flow. A consuming project owns business data and semantics. Its trajectory workflow should add a
project `Measurer` when a business value can be deterministically derived, a `Detector` when a
repeated domain pattern should become a Finding, and a `Verifier` when the business supplies an
explicit threshold, reference, or rubric. Register those subclasses in the project runner; do not
move business tool names, task taxonomies, thresholds, or owners into this package. Attribution and
the resulting business change are the trajectory skill's last mile, including distinguishing
individual usage from agent, integration/infrastructure, and knowledge/organizational gaps.

`trajectory_harness` owns the trajectory-specific report sections and HTML entry point.
Report functions can aggregate full runs or accept persisted `Metric` values for historical
trends. Trend time comes from `TrajectoryAnalysisRun.created_at`; `run_id` is only an opaque identity,
so callers may schedule runs weekly, per release, or on demand. The final low-level document
rendering remains in `harness_common.report_kit`, so consumers can append business-specific
`Section` values without writing HTML. A domain may pass `ParetoSpec` with explicit effect and cost
Metric selectors; the report then shows completion, duration p95, and dominated runs without
guessing which quality metric represents effect.

The facade writes `trajectories-<index>.atif.jsonl`, `dataset.json`, one current `run.json`, `report.html`, and `verdict.json` under
`runs/<scope>/<run-id>/`. The dataset manifest indexes trajectory IDs and files, labels, and build health;
the run artifact contains detector findings, verifier judgments, measurement evidence, metrics,
and references to trajectory IDs. Historical runs are report inputs rather than copies inside the current run,
avoiding quadratic storage. Without a domain verdict policy, successful analysis is `skipped`
rather than silently treating findings as gates.

See [`../../../docs/trajectory.md`](../../../docs/trajectory.md) for the model and
its boundary with eval/trace analysis.

### Session and Global measurements

`measurement_views(run, trajectories=dataset.trajectories)` projects the selected Run's recorded measurements into
Session summaries with Step evidence and one Global summary without a Session distribution. The catalog supplies
names, units and declared aggregation, so new registered measurers require no metric-specific rendering code.
Missing values remain null with coverage/status; measured zero remains zero. `TrajectoryReportBuilder` exports
`measurement-views.json` and renders both tables; offline rerender never executes the analysis plugins again.
See the repository's `docs/trajectory.md` for scope and aggregation rules.
