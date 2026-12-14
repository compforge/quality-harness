"""Generation-provenance projection for trajectory reports."""

from __future__ import annotations

import json
from typing import Sequence

from harness_common.report_kit import Section, Table

from trajectory_harness.intervention import generation_groups
from trajectory_harness.run import TrajectoryAnalysisRun


def generation_provenance_section(
    runs: Sequence[TrajectoryAnalysisRun],
) -> Section:
    rows = []
    for run in runs:
        for generation, trajectory_ids in generation_groups(run):
            rows.append(
                [
                    run.run_id,
                    run.dataset_id,
                    str(len(trajectory_ids)),
                    generation.get("agent_revision", "unknown"),
                    generation.get("instruction_version", "unknown"),
                    generation.get("skill_version", "unknown"),
                    generation.get("tool_contract_version", "unknown"),
                    generation.get("model", "unknown"),
                    generation.get("loop_config", "unknown"),
                    generation.get("orchestration", "unknown"),
                    _extra_fields(generation),
                ]
            )
    return Section(
        heading="Generation provenance",
        blocks=[
            Table(
                columns=[
                    "Run",
                    "Dataset",
                    "Trajectories",
                    "Agent revision",
                    "Instructions",
                    "Skills",
                    "Tool contract",
                    "Model",
                    "Loop",
                    "Orchestration",
                    "Metadata",
                ],
                rows=rows,
            )
        ]
        if rows
        else [],
    )


def _extra_fields(generation: dict[str, str]) -> str:
    known = {
        "agent_revision",
        "instruction_version",
        "skill_version",
        "tool_contract_version",
        "model",
        "loop_config",
        "orchestration",
    }
    extra = {key: value for key, value in generation.items() if key not in known}
    return json.dumps(extra, ensure_ascii=False, sort_keys=True) if extra else "—"
