"""Evaluate an explicit threshold against one derived trajectory measurement."""

from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Literal

from trajectory_harness.evaluation.evaluator import (
    EvaluationResult,
    EvaluatorKind,
    EvaluatorSpec,
)
from trajectory_harness.observation.atif import Trajectory
from trajectory_harness.observation.measurer import Measurements
from trajectory_harness.observation.model import AnalysisCategory

ThresholdComparison = Literal["at_most", "at_least"]


@dataclass(frozen=True, slots=True)
class MeasurementThresholdEvaluator:
    """Apply one caller-owned hard criterion to a named numeric measurement."""

    evaluator_id: str
    title: str
    measurer_id: str
    measurement: str
    threshold: float
    comparison: ThresholdComparison = "at_most"
    category: AnalysisCategory = "cost"
    kind: EvaluatorKind = "domain"
    owner: str = ""

    def __post_init__(self) -> None:
        if not self.evaluator_id:
            raise ValueError("measurement threshold evaluator_id must not be empty")
        if not self.measurer_id or not self.measurement:
            raise ValueError("measurement threshold source must not be empty")
        if not math.isfinite(self.threshold):
            raise ValueError("measurement threshold must be finite")
        if self.comparison not in ("at_most", "at_least"):
            raise ValueError("measurement threshold comparison is unsupported")

    @property
    def spec(self) -> EvaluatorSpec:
        operator = "<=" if self.comparison == "at_most" else ">="
        return EvaluatorSpec(
            evaluator_id=self.evaluator_id,
            title=self.title,
            description=(
                f"Evaluate {self.measurer_id}.{self.measurement} {operator} "
                f"{self.threshold:g}."
            ),
            category=self.category,
            kind=self.kind,
            owner=self.owner,
            rule_type="hard",
        )

    def evaluate(
        self,
        trajectory: Trajectory,
        *,
        measurements: Measurements = (),
        reference: Trajectory | None = None,
    ) -> EvaluationResult:
        del trajectory, reference
        candidates = tuple(
            result for result in measurements if result.measurer_id == self.measurer_id
        )
        if not candidates:
            return EvaluationResult(
                evaluator_id=self.evaluator_id,
                status="not_applicable",
                explanation=f"Measurement source {self.measurer_id!r} is absent.",
            )
        if len(candidates) > 1:
            return EvaluationResult(
                evaluator_id=self.evaluator_id,
                status="error",
                explanation=(
                    f"Measurement source {self.measurer_id!r} is ambiguous: "
                    f"found {len(candidates)} results."
                ),
            )

        result = candidates[0]
        if result.status == "error":
            return EvaluationResult(
                evaluator_id=self.evaluator_id,
                status="error",
                explanation=(
                    f"Measurement source {self.measurer_id!r} failed: "
                    f"{result.explanation}"
                ),
            )
        if result.status != "measured" or self.measurement not in result.measurements:
            return EvaluationResult(
                evaluator_id=self.evaluator_id,
                status="not_applicable",
                explanation=(
                    f"Measurement {self.measurer_id}.{self.measurement} is unavailable."
                ),
            )

        value = result.measurements[self.measurement]
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            return EvaluationResult(
                evaluator_id=self.evaluator_id,
                status="error",
                explanation=(
                    f"Measurement {self.measurer_id}.{self.measurement} is not numeric."
                ),
            )

        passed = (
            value <= self.threshold
            if self.comparison == "at_most"
            else value >= self.threshold
        )
        operator = "<=" if self.comparison == "at_most" else ">="
        return EvaluationResult(
            evaluator_id=self.evaluator_id,
            status="evaluated",
            verdict="pass" if passed else "fail",
            explanation=(
                f"Observed {self.measurer_id}.{self.measurement}={value:g}; "
                f"required {operator} {self.threshold:g}."
            ),
            step_ids=result.step_ids,
        )
