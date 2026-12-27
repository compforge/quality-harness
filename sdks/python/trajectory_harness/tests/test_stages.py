"""Use the five stage APIs independently of HTML rendering."""

from dataclasses import replace

from spec_case import case, link

from trajectory_harness import TrajectoryAnalysisRunner, TrajectoryDataset
from trajectory_harness.diagnosis import detection_evidence, failure_evidence
from trajectory_harness.evaluation.evaluators import ExecutionSuccessEvaluator
from trajectory_harness.intervention import generation_groups
from trajectory_harness.observation import ExecutionResult, StepMetrics
from trajectory_harness.observation.detectors import TextRepetitionDetector
from trajectory_harness.observation.measurers import ModelUsageMeasurer
from trajectory_harness.observation.model import make_atif_step, make_atif_trajectory
from trajectory_harness.verification import MetricSelector, ParetoSpec, compare_runs


def _run(revision, message, tokens):
    trajectory = make_atif_trajectory(
        trajectory_id=f"task-{revision}",
        generation={"instruction_version": revision},
        steps=[
            make_atif_step(
                step_id=1,
                operation="inference",
                message=message,
                metrics=StepMetrics(input_tokens=100, output_tokens=tokens),
            ),
        ],
        execution=ExecutionResult(outcome="completed"),
    )
    runner = TrajectoryAnalysisRunner(
        detectors=(TextRepetitionDetector(),),
        measurers=(ModelUsageMeasurer(),),
        evaluators=(ExecutionSuccessEvaluator(),),
    )
    return runner.run(
        TrajectoryDataset("tasks", revision, (trajectory,)), run_id=revision
    )


@case(
    "trajectory_intervention",
    "Compare new executions without treating an observed pattern as a failed evaluation",
)
@link("repo://docs/domains/trajectory.md")
def test_repeated_output_can_pass_and_improve_on_a_new_execution():
    baseline = _run("v1", "repeated text. " * 3, 30)
    candidate = _run("v2", "concise answer", 10)
    assert baseline.evaluations[0].results[0].verdict == "pass"
    [(row, _, finding)] = detection_evidence(baseline)
    assert row.trajectory.trajectory_id == "task-v1"
    assert finding.code == "text_repetition"
    assert finding.step_ids == ("1",)
    assert list(failure_evidence(baseline)) == []
    [(_, _, finding)] = detection_evidence(candidate)
    assert finding is None
    [(config, ids)] = generation_groups(candidate)
    assert config["instruction_version"] == "v2"
    assert ids == ("task-v2",)

    axes = ParetoSpec(
        effect=MetricSelector(
            "evaluation.pass",
            "rate",
            "maximize",
            (("evaluator_id", "execution_success"),),
        ),
        cost=MetricSelector(
            "measurement.value", "mean", "minimize", (("measurement", "total_tokens"),)
        ),
    )
    missing = replace(candidate, run_id="missing", metrics=())
    points, unmatched = compare_runs([baseline, candidate, missing], axes)
    assert [(p.effect.value, p.cost.value, p.dominated) for p in points] == [
        (1, 130, True),
        (1, 110, False),
    ]
    assert [(u.run.run_id, u.effect_matches, u.cost_matches) for u in unmatched] == [
        ("missing", 0, 0)
    ]
