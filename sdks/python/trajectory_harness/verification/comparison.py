"""Compare effect and cost on recorded runs using explicit objectives."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Literal, Sequence

from trajectory_harness.observation.metrics import Metric, MetricAggregation
from trajectory_harness.run import TrajectoryAnalysisRun

Objective = Literal["maximize", "minimize"]


@dataclass(frozen=True, slots=True)
class MetricSelector:
    """Select one Metric per run for an explicitly owned comparison objective."""

    name: str
    aggregation: MetricAggregation
    objective: Objective
    dimensions: tuple[tuple[str, str], ...] = ()

    def matches(self, metric: Metric) -> bool:
        actual = dict(metric.dimensions)
        return (
            metric.name == self.name
            and metric.aggregation == self.aggregation
            and all(actual.get(key) == value for key, value in self.dimensions)
        )


@dataclass(frozen=True, slots=True)
class ParetoSpec:
    """Domain-selected effect and cost axes; the Harness never guesses them."""

    effect: MetricSelector
    cost: MetricSelector


@dataclass(frozen=True, slots=True)
class ParetoPoint:
    run: TrajectoryAnalysisRun
    effect: Metric
    cost: Metric
    completion: Metric | None
    duration_p95: Metric | None
    dominated: bool


@dataclass(frozen=True, slots=True)
class UnmatchedRun:
    run: TrajectoryAnalysisRun
    effect_matches: int
    cost_matches: int


def compare_runs(
    runs: Sequence[TrajectoryAnalysisRun],
    spec: ParetoSpec,
) -> tuple[list[ParetoPoint], list[UnmatchedRun]]:
    """Compare caller-selected runs and surface missing or ambiguous metric matches."""
    comparable = []
    issues = []
    points = []
    for run in runs:
        effects = [metric for metric in run.metrics if spec.effect.matches(metric)]
        costs = [metric for metric in run.metrics if spec.cost.matches(metric)]
        if len(effects) != 1 or len(costs) != 1:
            issues.append(UnmatchedRun(run, len(effects), len(costs)))
            continue
        points.append((run, effects[0], costs[0]))

    for index, (run, effect, cost) in enumerate(points):
        dominated = any(
            _dominates(
                other_effect.value,
                other_cost.value,
                effect.value,
                cost.value,
                spec,
            )
            for other_index, (_, other_effect, other_cost) in enumerate(points)
            if other_index != index
        )
        target_dimensions = tuple(
            item for item in spec.effect.dimensions if item[0] == "target"
        )
        completion = _summary_metric(
            run.metrics,
            "execution.completion",
            "rate",
            target_dimensions,
        )
        duration_p95 = _summary_metric(
            run.metrics,
            "execution.duration_ms",
            "p95",
            target_dimensions,
        )
        comparable.append(
            ParetoPoint(run, effect, cost, completion, duration_p95, dominated)
        )
    return comparable, issues


def _dominates(
    candidate_effect: float,
    candidate_cost: float,
    effect: float,
    cost: float,
    spec: ParetoSpec,
) -> bool:
    effect_better = _at_least_as_good(candidate_effect, effect, spec.effect.objective)
    cost_better = _at_least_as_good(candidate_cost, cost, spec.cost.objective)
    strictly_better = candidate_effect != effect or candidate_cost != cost
    return effect_better and cost_better and strictly_better


def _at_least_as_good(candidate: float, current: float, objective: Objective) -> bool:
    return candidate >= current if objective == "maximize" else candidate <= current


def _summary_metric(
    metrics: tuple[Metric, ...],
    name: str,
    aggregation: MetricAggregation,
    dimensions: tuple[tuple[str, str], ...],
) -> Metric | None:
    matches = [
        metric
        for metric in metrics
        if (
            metric.name == name
            and metric.aggregation == aggregation
            and all(
                dict(metric.dimensions).get(key) == value for key, value in dimensions
            )
        )
    ]
    return matches[0] if len(matches) == 1 else None
