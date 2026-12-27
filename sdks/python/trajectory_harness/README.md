# trajectory_harness

Consume standard ATIF v2.0 agent trajectories, adapt other recordings to ATIF, derive
measurements, discover patterns, evaluate criteria, aggregate dataset-level metrics, and render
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
and `Evaluator` (checking an explicit criterion). Both component types declare two independent
dimensions: `category="cost" | "effect"` and `rule_type="hard" | "soft"`.

ATIF Trajectory is the standardized fact and evaluation input; SessionView is an observation
read model projected from it, and TUI/Web render that view. Multiple trajectory documents can
contribute to one explicitly attributed Session. The complementary views follow different subjects:
actual request messages → Prompt View; loop execution → ATIF Trajectory → SessionView;
business work across loops and operations → JobView. SessionView may also come directly from other
recordings; it does not replace ATIF storage. Scores remain separate, with trajectory/step evidence.
See [facts and views](../../../docs/domains/trajectory.md#事实来源与视图投影) for identities and boundaries.

## Browse recorded trajectories

```sh
trajectory-viewer ./trajectories/ -o review.html
```

Open the generated HTML locally. The command accepts one consolidated ATIF v2 file or scans a
directory recursively for `*.jsonl`. Each file is one document and may contain several paths.
Unreadable files appear in the skipped list. The command fails if no paths are readable.
The output embeds the recorded steps, including any captured prompts and tool results.

Filter by file or search by ID, agent, model or status. Select a path to inspect a step or
action. Path duration uses the reported total, execution duration or start/end interval.
Token columns prefer path totals (which may include copied steps) and fall back to available
native model measurements. Tool counts include observed native executions. Missing values show
as a dash. Projects own Job grouping and can link directly into the report with a URL-encoded
fragment such as `#file=day.jsonl&trajectory=run-1&step=2&action=call-1`. Step and action are optional.

## Five stages

The package root owns datasets, runs, persistence and orchestration. Use stage packages for
analysis. Projects supply their own rules, evidence, changes and comparison criteria as needed.

| Package | Responsibility |
| --- | --- |
| `observation` | Read ATIF, derive measurements, aggregate metrics and detect findings. A smell can describe a known pattern. |
| `evaluation` | Apply criteria or rubrics to a trajectory. A project policy can issue a run verdict. |
| `diagnosis` | Locate findings and failures in recorded evidence. Check hypotheses against the original steps. |
| `intervention` | Group trajectories by recorded generation settings. The project applies and records the change. |
| `verification` | Compare runs from comparable executions using explicit effect and cost metrics. |

For example, check whether a new instruction reduces token usage while preserving execution
success. Export two comparable sets of executions to consolidated ATIF first.

```python
from trajectory_harness import TrajectoryAnalysisRunner, TrajectoryDataset
from trajectory_harness.diagnosis import detection_evidence, failure_evidence
from trajectory_harness.evaluation.evaluators import ExecutionSuccessEvaluator
from trajectory_harness.intervention import generation_groups
from trajectory_harness.observation import ATIFJsonLoader
from trajectory_harness.observation.detectors import TextRepetitionDetector
from trajectory_harness.observation.measurers import ModelUsageMeasurer
from trajectory_harness.verification import MetricSelector, ParetoSpec, compare_runs

runner = TrajectoryAnalysisRunner(
    measurers=(ModelUsageMeasurer(),),
    detectors=(TextRepetitionDetector(),),
    evaluators=(ExecutionSuccessEvaluator(),),
)


def analyze(version):
    paths = ATIFJsonLoader().load(f"{version}.atif.jsonl")
    dataset = TrajectoryDataset("tasks", version, tuple(paths))
    return runner.run(dataset, run_id=version)


baseline = analyze("baseline")
for row, result, finding in detection_evidence(baseline):
    if finding:
        print(row.trajectory.trajectory_id, finding.code, finding.step_ids)
print(list(failure_evidence(baseline)))

candidate = analyze("candidate")
for run in (baseline, candidate):
    print(run.run_id, list(generation_groups(run)))

axes = ParetoSpec(
    effect=MetricSelector(
        "evaluation.pass", "rate", "maximize", (("evaluator_id", "execution_success"),)
    ),
    cost=MetricSelector(
        "measurement.value", "mean", "minimize", (("measurement", "total_tokens"),)
    ),
)
points, unmatched = compare_runs([baseline, candidate], axes)
```

Each axis must match exactly one metric per run. Check `unmatched` for missing or ambiguous
matches. Re-evaluating the same dataset can test a new rule. To test a change in agent
behavior, collect new executions. The comparison alone cannot establish causality.

`dataset.json` uses schema 5 and indexes the ATIF documents. `run.json` uses schema 6
with `evaluator_specs`, `evaluations`, and `evaluation.*` metrics. Rebuild runs from the
dataset when upgrading. Import rendering functions and `TrajectoryReportBuilder` from
`trajectory_harness.report`.

## Observe smells

A `Smell` describes an observable pattern and gives counterexamples. Select detectors explicitly.
For example, `RepeatedToolCallDetector` matches identical arguments, `ToolCallLoopDetector` finds
repeating batches, and `RepeatedToolObservationDetector` flags changed arguments with identical
text results. `TextRepetitionDetector` scans individual agent text parts for repeated fragments.
See [detection boundaries](../../../docs/domains/trajectory.md#trajectory-smells) before interpreting a match.

```python
from trajectory_harness.observation import DetectorSpec, Smell
from trajectory_harness.observation.smells import TEXT_REPETITION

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
)
from trajectory_harness.report import TrajectoryReportBuilder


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
        from trajectory_harness.observation.model import trajectory_metadata

        return str(trajectory_metadata(trajectory).get("review_stage", ""))


class ReviewReport(TrajectoryReportBuilder):
    report_title = "Weekly review trajectories"


harness = TrajectoryHarness(
    builder=ReviewDatasetBuilder(source=review_source, loader=review_loader),
    runner=ReviewRunner(
        detectors=review_detectors,
        evaluators=review_evaluators,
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
evaluator, measurer, and metric execution over that fixed dataset. `TrajectoryReportBuilder` owns the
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
       -> Evaluator -> EvaluationResult (verdict and/or score)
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

Common detectors and evaluators ship with the Harness. Detectors discover patterns and produce
Findings without a verdict; Evaluators check explicit criteria and produce a verdict and/or score.
Either may analyze cost or effect, and either may be implemented as a hard deterministic rule or
a soft model-based rule. Measurers are the implementation mechanism that derives factual
per-trajectory Measurements before Detector and Evaluator execution. `aggregate_metrics` turns
execution facts, failures, detections, evaluations, and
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
Optimization patterns are findings, not execution failures, evaluator verdicts, or raw
measurements. For example, exact repeated tool calls produce a `Finding`. The finding records an
interpreted problem pattern and evidence separately from hypotheses such as missing batching,
unclear tool guidance, or an ineffective repeat-call stopping strategy. Retry loops, unchanged
same-tool retries, exact post-compact refetches, oversized tool observations, short-decision churn,
and large growing contexts are also common Findings. `cache_retention_bloat` requires high cache
reuse together with large and growing context: the goal is reasonable cache behavior, not the
highest possible cache-hit ratio. Whether any retry, refresh, output, or retained context was
necessary remains a domain or experiment question.
Detector findings and Evaluator verdicts remain separate from runtime `Failure`: a domain rule may return
`verdict="fail"`, while `status="error"` is reserved for an evaluator that could not run.

The common detector catalog grows around reusable findings from the three parts of an agent
loop: system prompt behavior, tool-set use, and loop mechanisms such as context and stopping.
This mapping is diagnostic rather than causal: one finding may point to several design surfaces,
while business-specific contracts and cross-loop pipeline judgments remain domain evaluators.
The HTML report keeps low-cardinality failure metrics and lists the affected trajectory IDs,
so consumers can correlate failures with case attributes without turning case IDs into metric
dimensions.

ATIF owns the trajectory format. The Harness owns derived measurements, reusable structural rules,
and execution flow. A consuming project owns business data and semantics. Its trajectory workflow should add a
project `Measurer` when a business value can be deterministically derived, a `Detector` when a
repeated domain pattern should become a Finding, and an `Evaluator` when the business supplies an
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
the run artifact contains detector findings, evaluator judgments, measurement evidence, metrics,
and references to trajectory IDs. Historical runs are report inputs rather than copies inside the current run,
avoiding quadratic storage. Without a domain verdict policy, successful analysis is `skipped`
rather than silently treating findings as gates.

See [`../../../docs/domains/trajectory.md`](../../../docs/domains/trajectory.md) for the model and
its boundary with eval/trace analysis.

### Session and Global measurements

`measurement_views(run, trajectories=dataset.trajectories)` projects the selected Run's recorded measurements into
Session summaries with Step evidence and one Global summary without a Session distribution. The catalog supplies
names, units and declared aggregation, so new registered measurers require no metric-specific rendering code.
Missing values remain null with coverage/status; measured zero remains zero. `TrajectoryReportBuilder` exports
`measurement-views.json` and renders both tables; offline rerender never executes the analysis plugins again.
See the repository's `docs/domains/trajectory.md` for scope and aggregation rules.

## Offline rankings

Use `trajectory_harness.evaluation.ranking` for an explicit project policy. Keep the
policy identifier, evidence references and its results beside the Worksheet. These results
do not change the recorded execution outcome or the run's verdict.

```python
from trajectory_harness.evaluation.ranking import Score, RankedTrajectory, RankedJob, Ranking
from trajectory_harness.report.ranking import render_ranked_report

# Illustrative project policy for one completed path from a dataset.
time = Score.measurement("Elapsed time", elapsed_seconds, best=5, worst=60, weight=1)
patterns = Score.penalties("Loops", findings, {"repetition": {"tool_call_loop": 25}}, weight=2)
score = Score.combine("Quality", (time, patterns))
row = RankedTrajectory(path.trajectory_id, "example", "Lookup", "success", "completed", score)
job = RankedJob.aggregate("request-1", "Lookup", "example", [(row, 1)], member_weight=2,
                          signals=(Score("Delivery", delivery_points, weight=3),))
ranking = Ranking("example-v1", "Short lookup tasks", (row,), (job,))
html = render_ranked_report(document, [path], ranking)
```

Supply a `Report` from `build_report` and the exact set of its ranked paths, each with
a unique ID. Map unsuccessful outcomes to `failure` with a recorded error code, or
`other` for pending, cancelled and unknown outcomes. Omit scores for both. Jobs may
include these members for inspection. Each Job combines its weighted mean over scored
members with optional Job-level scores. Use domain links to select members.

Scores range from 0 to 100. Measurement anchors set direction and clip the result.
Pass `None` for unavailable evidence. An observed empty findings list has no deductions.
Each penalty group charges its largest matching deduction once. Weighted means ignore
missing values, include explicit zeroes and remain absent when all inputs are missing.
The self-contained HTML includes raw records and report details. Handle it as sensitively
as the input dataset.
