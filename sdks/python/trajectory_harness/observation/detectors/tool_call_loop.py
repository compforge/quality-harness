"""Detect consecutive cycles of exact tool-call batches."""

from __future__ import annotations

from collections.abc import Iterator
from dataclasses import dataclass

from trajectory_harness.observation.tool_calls import tool_call_segments
from trajectory_harness.observation.atif import Trajectory
from trajectory_harness.observation.detector import (
    DetectionResult,
    DetectorSpec,
    Finding,
)
from trajectory_harness.observation.measurer import Measurements
from trajectory_harness.observation.model import step_id
from trajectory_harness.observation.smells import TOOL_CALL_LOOP


def _cycles(batches: dict[str, list[tuple[str, str]]]) -> Iterator[Finding]:
    ids = list(batches)
    sequence = list(batches.values())
    start = 0
    while start < len(sequence):
        # Prefer the shortest period and consume each observed cycle only once.
        for width in range(1, min(8, (len(sequence) - start) // 2) + 1):
            batch = sequence[start : start + width]
            end = start + width
            while sequence[end : end + width] == batch:
                end += width
            repeats = (end - start) // width
            if repeats < (3 if width == 1 else 2):
                continue
            yield Finding(
                code=TOOL_CALL_LOOP.code,
                severity="warning",
                summary=f"A sequence of {width} tool-call steps repeats {repeats} times.",
                step_ids=tuple(ids[start:end]),
            )
            start = end
            break
        else:
            start += 1


@dataclass(frozen=True, slots=True)
class ToolCallLoopDetector:
    spec: DetectorSpec = DetectorSpec(
        detector_id="tool_call_loop",
        title="Tool-call loops",
        description="Detect three identical consecutive tool-call steps or two copies of a cycle of 2–8 tool-call steps within one interaction.",
        category="cost",
        kind="common",
        owner="trajectory_harness",
        smells=(TOOL_CALL_LOOP,),
    )

    def detect(
        self, trajectory: Trajectory, *, measurements: Measurements = ()
    ) -> DetectionResult:
        covered = 0
        findings = []
        for calls in tool_call_segments(trajectory):
            # Treat calls from the same ATIF step as one batch, not serial retries.
            batches: dict[str, list[tuple[str, str]]] = {}
            for call in calls:
                batches.setdefault(step_id(call.step), []).append(call.signature)
            covered += len(batches)
            findings.extend(_cycles(batches))
        if not covered:
            return DetectionResult(
                self.spec.detector_id,
                "not_applicable",
                explanation="No recorded tool calls.",
            )
        return DetectionResult(
            self.spec.detector_id,
            "analyzed",
            findings=tuple(findings),
            explanation=f"Detected {len(findings)} repeating sequences in {covered} tool-call steps.",
        )
