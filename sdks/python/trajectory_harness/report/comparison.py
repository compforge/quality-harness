"""Explicit effect-cost comparison projection for trajectory reports."""

from __future__ import annotations

from typing import Sequence

from harness_common.report_kit import Section, Table

from trajectory_harness.run import TrajectoryAnalysisRun
from trajectory_harness.verification import ParetoSpec, compare_runs


def pareto_section(
    runs: Sequence[TrajectoryAnalysisRun],
    spec: ParetoSpec,
) -> Section:
    points, unmatched = compare_runs(runs, spec)
    rows = [
        [
            point.run.run_id,
            point.run.dataset_id,
            point.run.dataset_version or "—",
            _number(point.effect.value),
            _number(point.cost.value),
            _number(point.completion.value) if point.completion else "—",
            _number(point.duration_p95.value) if point.duration_p95 else "—",
            "yes" if point.dominated else "no",
        ]
        for point in points
    ]
    issues = [
        [
            item.run.run_id,
            item.run.dataset_id,
            str(item.effect_matches),
            str(item.cost_matches),
        ]
        for item in unmatched
    ]
    blocks = []
    if rows:
        blocks.append(
            Table(
                columns=[
                    "Run",
                    "Dataset",
                    "Version",
                    "Effect",
                    "Cost",
                    "Completion",
                    "Duration p95",
                    "Dominated",
                ],
                rows=rows,
            )
        )
    if issues:
        blocks.append(
            Table(
                columns=["Run", "Dataset", "Effect matches", "Cost matches"],
                rows=issues,
            )
        )
    return Section(heading="Effect-cost Pareto comparison", blocks=blocks)


def _number(value: float) -> str:
    if value.is_integer():
        return str(int(value))
    return f"{value:.4f}".rstrip("0").rstrip(".")
