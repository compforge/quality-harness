from __future__ import annotations

from datetime import datetime, timezone

from trajectory_harness import TrajectoryAnalysisRun
from trajectory_harness.evaluation import evaluate
from trajectory_harness.evaluation.evaluators import ExecutionSuccessEvaluator
from trajectory_harness.observation import (
    ExecutionResult,
    Failure,
    Metric,
    aggregate_metrics,
)
from trajectory_harness.observation.model import (
    make_atif_step as Step,
)
from trajectory_harness.observation.model import (
    make_atif_trajectory as Trajectory,
)
from trajectory_harness.report import build_report, render_report_html


def _run(run_id: str, day: int, success: bool) -> TrajectoryAnalysisRun:
    failure = None
    if not success:
        failure = Failure(
            kind="llm",
            phase="request",
            error_type="timeout",
            code="APITimeoutError",
        )
    trajectory = Trajectory(
        trajectory_id=f"trajectory-{run_id}",
        steps=(
            Step(
                step_id=f"step-{run_id}",
                parent_step_id=None,
                operation="chat",
                name="model",
                start_ms=0,
                duration_ms=10,
                status="error" if failure else "ok",
                failure=failure,
            ),
        ),
        execution=ExecutionResult(
            outcome="completed" if success else "timeout",
            duration_ms=10 if success else 30,
            failure=failure,
        ),
    )
    evaluator = ExecutionSuccessEvaluator()
    return TrajectoryAnalysisRun(
        run_id=run_id,
        created_at=datetime(2026, 8, day, tzinfo=timezone.utc),
        dataset_id="reviews",
        dataset_version="",
        trajectory_ids=(trajectory.trajectory_id,),
        trajectory_targets=((trajectory.trajectory_id, "review1"),),
        evaluations=(
            evaluate(
                trajectory,
                [evaluator],
                target="review1",
                category="effect",
            ),
        ),
        evaluator_specs=(evaluator.spec,),
        annotation_count=1,
    )


def test_aggregate_metrics_combines_execution_failure_and_evaluation():
    metrics = aggregate_metrics(_run("run-2", 2, False))
    by_name = {metric.qualified_name: metric.value for metric in metrics}

    assert by_name["execution.timeout.rate{target=review1}"] == 1
    assert (
        by_name[
            "evaluation.pass.rate{target=review1,category=effect,"
            "evaluator_id=execution_success}"
        ]
        == 0
    )
    assert (
        by_name[
            "failure.count{target=review1,impact=execution,kind=llm,"
            "phase=request,error_type=timeout}"
        ]
        == 1
    )
    assert Metric.from_dict(metrics[0].to_dict()) == metrics[0]
    assert TrajectoryAnalysisRun.from_dict(
        _run("roundtrip", 2, False).to_dict()
    ) == _run("roundtrip", 2, False)


def test_html_report_contains_catalog_failures_and_categorical_trends():
    runs = [_run("baseline", 1, True), _run("candidate", 3, False)]
    persisted_metrics = [metric for run in runs for metric in aggregate_metrics(run)]
    html = render_report_html(
        runs,
        title="Weekly trajectory quality",
        metrics=persisted_metrics,
    )

    assert "Weekly trajectory quality" in html
    assert "execution_success" in html
    assert "timeout" in html
    assert "trajectory-candidate" in html
    assert "APITimeoutError" in html
    assert '"type": "time"' in html
    assert "2026-08-01T00:00:00+00:00" in html
    assert "2026-08-03T00:00:00+00:00" in html


def test_html_counts_runs_and_exposes_target_dimension():
    html = render_report_html([_run("targeted", 2, True)])

    assert "Runs:</b> 1" in html
    assert "target=review1" in html
    assert '"type": "time"' not in html


def test_evaluation_trend_uses_only_its_own_points_across_runs():
    baseline = _run("baseline", 1, True)
    candidate = _run("candidate", 3, False)
    report = build_report([candidate, baseline])
    trends = next(
        section for section in report.sections if section.heading == "Metric trends"
    )
    chart = next(
        block
        for block in trends.blocks
        if block.title.startswith("evaluation.pass.rate")
    )
    [series] = chart.series
    assert series.points == [
        (baseline.created_at.isoformat(), 1),
        (candidate.created_at.isoformat(), 0),
    ]
