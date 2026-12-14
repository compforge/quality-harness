"""One analysis worksheet over a fixed trajectory dataset."""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime
from typing import Any

from trajectory_harness.evaluation.evaluator import EvaluatorSpec, TrajectoryEvaluation
from trajectory_harness.observation.atif import Trajectory
from trajectory_harness.observation.detector import DetectorSpec, TrajectoryDetection
from trajectory_harness.observation.loaders.atif_json import (
    decode_documents,
    encode_documents,
)
from trajectory_harness.observation.measurer import (
    MeasurerSpec,
    TrajectoryMeasurement,
)
from trajectory_harness.observation.metrics import Metric
from trajectory_harness.observation.model import (
    require_trajectory_id,
)


@dataclass(frozen=True, slots=True)
class TrajectoryAnalysisRun:
    """One Worksheet produced by evaluating a fixed trajectory dataset version."""

    run_id: str
    created_at: datetime
    dataset_id: str
    dataset_version: str
    trajectory_ids: tuple[str, ...]
    trajectory_targets: tuple[tuple[str, str], ...] = ()
    detections: tuple[TrajectoryDetection, ...] = ()
    detector_specs: tuple[DetectorSpec, ...] = ()
    evaluations: tuple[TrajectoryEvaluation, ...] = ()
    evaluator_specs: tuple[EvaluatorSpec, ...] = ()
    measurements: tuple[TrajectoryMeasurement, ...] = ()
    measurer_specs: tuple[MeasurerSpec, ...] = ()
    annotation_count: int | None = None
    metrics: tuple[Metric, ...] = ()
    metadata: dict[str, Any] = field(default_factory=dict)

    def target_for(self, trajectory_id: str) -> str:
        return dict(self.trajectory_targets).get(trajectory_id, "")

    @property
    def result_trajectories(self) -> tuple[Trajectory, ...]:
        """Deduplicate trajectories represented by any worksheet cell."""
        return tuple(
            {
                item.trajectory.trajectory_id: item.trajectory
                for item in (*self.detections, *self.evaluations, *self.measurements)
            }.values()
        )

    def to_dict(self) -> dict[str, Any]:
        return {
            **self.worksheet(),
            "atif_documents": encode_documents(self.result_trajectories),
        }

    def worksheet(self) -> dict[str, Any]:
        """Persist only results when the dataset already supplies trajectory facts."""
        return {
            "run_id": self.run_id,
            "created_at": self.created_at.isoformat(),
            "dataset_id": self.dataset_id,
            "dataset_version": self.dataset_version,
            "trajectory_ids": list(self.trajectory_ids),
            "trajectory_targets": dict(self.trajectory_targets),
            "detections": [item.to_dict() for item in self.detections],
            "detector_specs": [item.to_dict() for item in self.detector_specs],
            "evaluations": [item.to_dict() for item in self.evaluations],
            "evaluator_specs": [item.to_dict() for item in self.evaluator_specs],
            "measurements": [item.to_dict() for item in self.measurements],
            "measurer_specs": [item.to_dict() for item in self.measurer_specs],
            "annotation_count": self.annotation_count,
            "metrics": [item.to_dict() for item in self.metrics],
            "metadata": dict(self.metadata),
        }

    @classmethod
    def from_dict(cls, value: dict[str, Any]) -> TrajectoryAnalysisRun:
        trajectories = {
            require_trajectory_id(trajectory): trajectory
            for trajectory in decode_documents(value["atif_documents"])
        }

        return cls.from_worksheet(value, trajectories)

    @classmethod
    def from_worksheet(
        cls, value: dict[str, Any], trajectories: dict[str, Trajectory]
    ) -> TrajectoryAnalysisRun:
        def trajectory_for(item: dict[str, Any]) -> Trajectory:
            trajectory_id = str(item["trajectory_id"])
            try:
                return trajectories[trajectory_id]
            except KeyError as error:
                raise ValueError(
                    f"run item references unknown trajectory {trajectory_id!r}"
                ) from error

        targets = value.get("trajectory_targets") or {}
        return cls(
            run_id=str(value["run_id"]),
            created_at=datetime.fromisoformat(str(value["created_at"])),
            dataset_id=str(value["dataset_id"]),
            dataset_version=str(value.get("dataset_version") or ""),
            trajectory_ids=tuple(
                str(item) for item in value.get("trajectory_ids", trajectories)
            ),
            trajectory_targets=tuple(
                (str(key), str(item)) for key, item in targets.items()
            ),
            detections=tuple(
                TrajectoryDetection.from_dict(item, trajectory=trajectory_for(item))
                for item in value.get("detections", ())
            ),
            detector_specs=tuple(
                DetectorSpec.from_dict(item) for item in value.get("detector_specs", ())
            ),
            evaluations=tuple(
                TrajectoryEvaluation.from_dict(item, trajectory=trajectory_for(item))
                for item in value.get("evaluations", ())
            ),
            evaluator_specs=tuple(
                EvaluatorSpec.from_dict(item)
                for item in value.get("evaluator_specs", ())
            ),
            measurements=tuple(
                TrajectoryMeasurement.from_dict(item, trajectory=trajectory_for(item))
                for item in value.get("measurements", ())
            ),
            measurer_specs=tuple(
                MeasurerSpec.from_dict(item) for item in value.get("measurer_specs", ())
            ),
            annotation_count=(
                int(value["annotation_count"])
                if value.get("annotation_count") is not None
                else None
            ),
            metrics=tuple(Metric.from_dict(item) for item in value.get("metrics", ())),
            metadata=dict(value.get("metadata") or {}),
        )
