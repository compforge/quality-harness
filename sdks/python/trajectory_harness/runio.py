"""Independent dataset/run artifacts for offline analysis and report rendering."""

from __future__ import annotations

import json
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from trajectory_harness.build import DatasetBuildResult, DatasetBuildSummary
from trajectory_harness.dataset import TrajectoryDataset
from trajectory_harness.observation.atif import Trajectory
from trajectory_harness.observation.loaders.atif_json import (
    atif_lines,
    documents,
    read_atif,
)
from trajectory_harness.run import TrajectoryAnalysisRun

DATASET_SCHEMA = 5
RUN_SCHEMA = 6
DATASET_FILE = "dataset.json"
RUN_FILE = "run.json"


@dataclass(frozen=True, slots=True)
class TrajectoryRunArtifact:
    """The fixed dataset plus one analysis run over that exact version."""

    build: DatasetBuildResult
    run: TrajectoryAnalysisRun

    def __post_init__(self) -> None:
        dataset = self.build.dataset
        identity = (dataset.dataset_id, dataset.version)
        if (self.run.dataset_id, self.run.dataset_version) != identity:
            raise ValueError("trajectory run does not match its dataset artifact")
        known_trajectory_ids = set(dataset.trajectory_by_id)
        if not set(self.run.trajectory_ids) <= known_trajectory_ids:
            raise ValueError("analysis run references an unknown trajectory")
        target_trajectory_ids = {item[0] for item in self.run.trajectory_targets}
        if len(self.run.trajectory_targets) != len(
            self.run.trajectory_ids
        ) or target_trajectory_ids != set(self.run.trajectory_ids):
            raise ValueError("every trajectory must have exactly one analysis target")
        result_trajectory_ids = {
            item.trajectory.trajectory_id
            for item in (
                *self.run.detections,
                *self.run.evaluations,
                *self.run.measurements,
            )
        }
        if not result_trajectory_ids <= set(self.run.trajectory_ids):
            raise ValueError("run result references a trajectory outside its Worksheet")
        for metric in self.run.metrics:
            if (metric.dataset_id, metric.dataset_version) != identity:
                raise ValueError("metric does not match its trajectory run")
            if metric.run_id != self.run.run_id:
                raise ValueError("metric does not match its enclosing run")

    @property
    def dataset(self) -> TrajectoryDataset:
        return self.build.dataset


def write_run_artifact(
    run_dir: str | Path, artifact: TrajectoryRunArtifact
) -> tuple[Path, Path]:
    """Persist one dataset and one current run; history is deliberately external."""

    directory = Path(run_dir)
    directory.mkdir(parents=True, exist_ok=True)
    dataset_path = write_dataset_artifact(directory, artifact.build)
    run_path = _write_json(directory / RUN_FILE, _run_to_dict(artifact.run))
    return dataset_path, run_path


def write_dataset_artifact(directory: str | Path, build: DatasetBuildResult) -> Path:
    """Persist a dataset independently so later runs need no recording source."""

    target_dir = Path(directory)
    target_dir.mkdir(parents=True, exist_ok=True)
    files = []
    for index, paths in enumerate(documents(build.dataset.trajectories)):
        name = f"trajectories-{index}.atif.jsonl"
        with (target_dir / name).open("w", encoding="utf-8") as output:
            output.writelines(atif_lines(paths))
        files.append(name)
    return _write_json(
        target_dir / DATASET_FILE,
        {
            "schema": DATASET_SCHEMA,
            "dataset": {
                **build.dataset.manifest(),
                "trajectory_files": files,
            },
            "build": build.summary.to_dict(),
        },
    )


def load_dataset_artifact(directory: str | Path) -> DatasetBuildResult:
    """Load a fixed dataset independently of any prior analysis run."""

    dataset_value = json.loads(
        (Path(directory) / DATASET_FILE).read_text(encoding="utf-8")
    )
    if dataset_value.get("schema") != DATASET_SCHEMA:
        raise ValueError(
            "unsupported trajectory dataset schema "
            f"{dataset_value.get('schema')!r}; expected {DATASET_SCHEMA}"
        )
    manifest = dataset_value["dataset"]
    paths = []
    for index, name in enumerate(manifest["trajectory_files"]):
        if name != f"trajectories-{index}.atif.jsonl":
            raise ValueError("invalid trajectory file reference")
        with (Path(directory) / name).open(encoding="utf-8") as stream:
            paths.extend(read_atif(stream))
    dataset = TrajectoryDataset.from_manifest(manifest, paths)
    return DatasetBuildResult(
        dataset=dataset,
        summary=DatasetBuildSummary.from_dict(dataset_value.get("build") or {}),
    )


def load_run_artifact(run_dir: str | Path) -> TrajectoryRunArtifact:
    """Load one run without touching a Source, Loader, Evaluator, or Measurer."""

    directory = Path(run_dir)
    build = load_dataset_artifact(directory)
    dataset = build.dataset
    run_value = json.loads((directory / RUN_FILE).read_text(encoding="utf-8"))
    run = _run_from_dict(run_value, dataset.trajectory_by_id)
    return TrajectoryRunArtifact(build=build, run=run)


def _run_to_dict(run: TrajectoryAnalysisRun) -> dict[str, Any]:
    return {"schema": RUN_SCHEMA, **run.worksheet()}


def _run_from_dict(
    value: dict[str, Any], trajectories: dict[str, Trajectory]
) -> TrajectoryAnalysisRun:
    if value.get("schema") != RUN_SCHEMA:
        raise ValueError(
            f"unsupported trajectory run schema {value.get('schema')!r}; "
            f"expected {RUN_SCHEMA}"
        )
    return TrajectoryAnalysisRun.from_worksheet(value, trajectories)


def _write_json(path: Path, value: dict[str, Any]) -> Path:
    temporary = path.with_name(f".{path.name}.tmp")
    temporary.write_text(
        json.dumps(value, indent=2, ensure_ascii=False) + "\n", encoding="utf-8"
    )
    temporary.replace(path)
    return path
