"""Evaluate tool execution success across a trajectory."""

from __future__ import annotations

from dataclasses import dataclass

from trajectory_harness.evaluation.evaluator import EvaluationResult, EvaluatorSpec
from trajectory_harness.observation.tool_calls import executions
from trajectory_harness.observation.atif import Trajectory
from trajectory_harness.observation.measurer import Measurements
from trajectory_harness.observation.model import (
    step_id,
)


@dataclass(frozen=True, slots=True)
class ToolSuccessEvaluator:
    spec: EvaluatorSpec = EvaluatorSpec(
        evaluator_id="tool_success",
        title="Tool success",
        description="Check whether tool executions in the trajectory succeeded.",
        category="effect",
        kind="common",
        owner="trajectory_harness",
    )

    def evaluate(
        self,
        trajectory: Trajectory,
        *,
        measurements: Measurements = (),
        reference: Trajectory | None = None,
    ) -> EvaluationResult:
        del measurements, reference
        calls = list(executions(trajectory.steps))
        if not calls:
            return EvaluationResult(
                evaluator_id=self.spec.evaluator_id,
                status="not_applicable",
                explanation="Trajectory contains no executed tool calls.",
            )

        failed = [call.step for call in calls if call.failed]
        success_rate = round((len(calls) - len(failed)) / len(calls), 3)
        return EvaluationResult(
            evaluator_id=self.spec.evaluator_id,
            status="evaluated",
            verdict="pass" if not failed else "fail",
            score=success_rate,
            explanation=(
                f"{len(calls) - len(failed)} of {len(calls)} tool calls succeeded."
            ),
            step_ids=tuple(step_id(step) for step in failed),
        )
