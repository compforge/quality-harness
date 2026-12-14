"""Trace an analysis back to observations without assigning causes."""

from collections.abc import Iterator
from dataclasses import dataclass

from trajectory_harness.observation import (
    DetectionResult,
    Failure,
    Finding,
    TrajectoryDetection,
)
from trajectory_harness.observation.model import step_failure, trajectory_execution
from trajectory_harness.run import TrajectoryAnalysisRun


@dataclass(frozen=True, slots=True)
class FailureEvidence:
    trajectory_id: str
    failure: Failure
    step_id: int | None = None


def failure_evidence(run: TrajectoryAnalysisRun) -> Iterator[FailureEvidence]:
    """Keep execution-level failures separate from failures at an individual step."""
    for trajectory in run.result_trajectories:
        for step in trajectory.steps:
            if failure := step_failure(step):
                yield FailureEvidence(trajectory.trajectory_id, failure, step.step_id)
        execution = trajectory_execution(trajectory)
        if execution and execution.failure:
            yield FailureEvidence(trajectory.trajectory_id, execution.failure)


def detection_evidence(
    run: TrajectoryAnalysisRun,
) -> Iterator[tuple[TrajectoryDetection, DetectionResult, Finding | None]]:
    """Keep the detector and its evidence together, including checks with no findings."""
    for detection in run.detections:
        for result in detection.results:
            for finding in result.findings or (None,):
                yield detection, result, finding
