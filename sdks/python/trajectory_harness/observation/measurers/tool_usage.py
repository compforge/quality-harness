"""Measure executed tool usage without inferring whether calls were necessary."""

from __future__ import annotations

from dataclasses import dataclass

from trajectory_harness.observation.tool_calls import ToolCall, executions
from trajectory_harness.observation.atif import Trajectory
from trajectory_harness.observation.measurer import (
    MeasurementResult,
    MeasurementSpec,
    MeasurerSpec,
)
from trajectory_harness.observation.model import (
    step_id,
)

_DISTRIBUTION_AGGREGATIONS = ("sum", "mean", "p50", "p95")


@dataclass(frozen=True, slots=True)
class ToolUsageMeasurer:
    """Measure executed tool calls, failures, latency, output size, and concurrency."""

    spec: MeasurerSpec = MeasurerSpec(
        measurer_id="tool_usage",
        title="Tool usage",
        description=(
            "Measure executed tool calls, normalized failures, duration, result "
            "coverage, result bytes, and observed concurrency."
        ),
        category="cost",
        owner="trajectory_harness",
        measurements=(
            MeasurementSpec(
                "duration_reported_call_count",
                "count",
                "Executed tool calls with recorded duration, including zero.",
                "neutral",
                _DISTRIBUTION_AGGREGATIONS,
            ),
            MeasurementSpec(
                "tool_call_count",
                "count",
                "Executed tool calls.",
                "neutral",
                _DISTRIBUTION_AGGREGATIONS,
            ),
            MeasurementSpec(
                "failed_tool_call_count",
                "count",
                "Executed tool calls carrying a normalized failure.",
                "neutral",
                _DISTRIBUTION_AGGREGATIONS,
            ),
            MeasurementSpec(
                "tool_failure_ratio",
                "ratio",
                "Failed executed tool calls divided by all executed tool calls.",
                "lower_is_better",
                ("mean", "p50", "p95"),
            ),
            MeasurementSpec(
                "tool_duration_ms",
                "ms",
                "Total duration of executed tool calls.",
                "neutral",
                _DISTRIBUTION_AGGREGATIONS,
            ),
            MeasurementSpec(
                "result_reported_call_count",
                "count",
                "Executed tool calls carrying output messages.",
                "neutral",
                _DISTRIBUTION_AGGREGATIONS,
            ),
            MeasurementSpec(
                "result_coverage_ratio",
                "ratio",
                "Tool calls carrying output messages divided by executed calls.",
                "higher_is_better",
                ("mean", "p50", "p95"),
            ),
            MeasurementSpec(
                "result_bytes",
                "byte",
                "UTF-8 JSON size of reported tool output messages.",
                "neutral",
                _DISTRIBUTION_AGGREGATIONS,
            ),
            MeasurementSpec(
                "average_result_bytes_per_call",
                "byte",
                "Mean reported tool-output size across calls carrying output.",
                "neutral",
                ("mean", "p50", "p95"),
            ),
            MeasurementSpec(
                "peak_result_bytes_per_call",
                "byte",
                "Largest reported tool-output size for one call.",
                "neutral",
                ("mean", "p50", "p95"),
            ),
            MeasurementSpec(
                "max_concurrent_tool_calls",
                "count",
                "Largest number of overlapping executed tool-call steps.",
                "neutral",
                ("mean", "p50", "p95"),
            ),
        ),
    )

    def measure(self, trajectory: Trajectory) -> MeasurementResult:
        calls = tuple(executions(trajectory.steps))
        if not calls:
            return MeasurementResult(
                measurer_id=self.spec.measurer_id,
                status="not_applicable",
                explanation="Trajectory contains no executed tool-call steps.",
            )

        failed = sum(call.failed for call in calls)
        result_sizes = tuple(
            size for call in calls if (size := call.output_bytes) is not None
        )
        measurements: dict[str, float | int | bool] = {
            "tool_call_count": len(calls),
            "failed_tool_call_count": failed,
            "tool_failure_ratio": round(failed / len(calls), 6),
            "result_reported_call_count": len(result_sizes),
            "result_coverage_ratio": round(len(result_sizes) / len(calls), 6),
            "result_bytes": sum(result_sizes),
            "max_concurrent_tool_calls": _max_concurrency(calls),
        }
        durations = [value for call in calls if (value := call.duration_ms) is not None]
        measurements["duration_reported_call_count"] = len(durations)
        if durations:
            measurements["tool_duration_ms"] = round(sum(durations), 6)
        if result_sizes:
            measurements["average_result_bytes_per_call"] = round(
                sum(result_sizes) / len(result_sizes), 6
            )
            measurements["peak_result_bytes_per_call"] = max(result_sizes)
        return MeasurementResult(
            measurer_id=self.spec.measurer_id,
            status="measured",
            measurements=measurements,
            explanation=(
                f"Observed {len(calls)} executed tool calls; "
                f"{len(result_sizes)} reported output messages."
            ),
            step_ids=tuple(step_id(call.step) for call in calls),
        )


def _max_concurrency(calls: tuple[ToolCall, ...]) -> int:
    intervals = [
        (call.start_ms, call.start_ms + duration)
        for call in calls
        if (duration := call.duration_ms) is not None and duration > 0
    ]
    if not intervals:
        return 1
    events = sorted(
        (event for start, end in intervals for event in ((start, 1), (end, -1))),
        key=lambda item: (item[0], item[1]),
    )
    current = 0
    peak = 0
    for _, change in events:
        current += change
        peak = max(peak, current)
    return max(1, peak)
