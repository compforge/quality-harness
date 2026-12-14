"""Observe adjacent repeated fragments in recorded agent output."""

from __future__ import annotations

import re
from collections.abc import Iterator
from dataclasses import dataclass

from trajectory_harness.observation.atif import Step, Trajectory
from trajectory_harness.observation.detector import (
    DetectionResult,
    DetectorSpec,
    Finding,
)
from trajectory_harness.observation.measurer import Measurements
from trajectory_harness.observation.measurers._tokens import MODEL_OPERATIONS
from trajectory_harness.observation.model import step_id, step_operation
from trajectory_harness.observation.smells import TEXT_REPETITION

# Bound the period even on long outputs with no repetition. No tokenizer is assumed.
_REPEAT = re.compile(r"(.{1,96}?)\1{2,}")


def _fragments(step: Step) -> Iterator[str]:
    for part in step.content or ():
        if part.text:
            yield part.text
        if part.reasoning and part.reasoning.get("text"):
            yield part.reasoning["text"]


def _repeats(text: str) -> bool:
    # Treat an end of message like the space between two identical phrases.
    for match in _REPEAT.finditer(text + " "):
        if len(match[0].strip()) >= 12 and any(c.isalnum() for c in match[1]):
            return True
    return False


@dataclass(frozen=True, slots=True)
class TextRepetitionDetector:
    spec: DetectorSpec = DetectorSpec(
        detector_id="text_repetition",
        title="Repeated agent text",
        description="Detect at least three adjacent copies of a 1–96 character fragment spanning at least 12 characters after whitespace normalization.",
        category="cost",
        kind="common",
        owner="trajectory_harness",
        smells=(TEXT_REPETITION,),
    )

    def detect(
        self, trajectory: Trajectory, *, measurements: Measurements = ()
    ) -> DetectionResult:
        covered = 0
        repeated = []
        for step in trajectory.steps:
            if (
                step.original_trajectory_id
                or step.source != "agent"
                or step_operation(step) not in MODEL_OPERATIONS
            ):
                continue
            texts = [
                " ".join(text.split()) for text in _fragments(step) if text.strip()
            ]
            if texts:
                covered += 1
                if any(_repeats(text) for text in texts):
                    repeated.append(step_id(step))
        if not covered:
            return DetectionResult(
                self.spec.detector_id,
                "not_applicable",
                explanation="No recorded agent text.",
            )
        summary = f"Adjacent repeated text in {len(repeated)} of {covered} agent steps with text."
        return DetectionResult(
            self.spec.detector_id,
            "analyzed",
            findings=(
                Finding(
                    code=TEXT_REPETITION.code,
                    severity="warning",
                    summary=summary,
                    step_ids=tuple(repeated),
                ),
            )
            if repeated
            else (),
            explanation=summary,
        )
