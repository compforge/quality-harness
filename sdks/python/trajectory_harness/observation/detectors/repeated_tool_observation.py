"""Find changed tool arguments that return identical recorded text."""

from __future__ import annotations

from dataclasses import dataclass
from itertools import groupby

from trajectory_harness.observation.tool_calls import ToolCall, tool_call_segments
from trajectory_harness.observation.atif import Step, Trajectory
from trajectory_harness.observation.detector import (
    DetectionResult,
    DetectorSpec,
    Finding,
)
from trajectory_harness.observation.measurer import Measurements
from trajectory_harness.observation.model import step_failure, step_id, step_status
from trajectory_harness.observation.smells import REPEATED_TOOL_OBSERVATION


def _single_output(step: Step) -> str | None:
    if step_failure(step) or step_status(step) == "error":
        return None
    if not step.actions or len(step.actions) != 1:
        return None
    action = step.actions[0]
    if action.failed or not action.output or len(action.output) != 1:
        return None
    text = action.output[0].text
    return text if isinstance(text, str) and text.strip() else None


def _key(call: ToolCall) -> tuple[str, str | None]:
    return call.name, _single_output(call.step)


@dataclass(frozen=True, slots=True)
class RepeatedToolObservationDetector:
    spec: DetectorSpec = DetectorSpec(
        detector_id="repeated_tool_observation",
        title="Repeated tool observation",
        description="Detect consecutive calls to one tool with different arguments and identical text results.",
        category="cost",
        kind="common",
        owner="trajectory_harness",
        smells=(REPEATED_TOOL_OBSERVATION,),
    )

    def detect(
        self, trajectory: Trajectory, *, measurements: Measurements = ()
    ) -> DetectionResult:
        covered = 0
        findings = []
        for calls in tool_call_segments(trajectory):
            for (_, text), group in groupby(calls, key=_key):
                if text is None:
                    continue
                matching = list(group)
                covered += len(matching)
                if len({call.signature for call in matching}) < 2:
                    continue
                findings.append(
                    Finding(
                        code=REPEATED_TOOL_OBSERVATION.code,
                        severity="info",
                        summary=f"{len(matching)} calls returned identical text despite argument changes.",
                        step_ids=tuple(step_id(call.step) for call in matching),
                    )
                )
        if not covered:
            return DetectionResult(
                self.spec.detector_id,
                "not_applicable",
                explanation="No unambiguous single-call text results.",
            )
        return DetectionResult(
            self.spec.detector_id,
            "analyzed",
            findings=tuple(findings),
            explanation=f"Found {len(findings)} repeated observations among {covered} eligible calls.",
        )
