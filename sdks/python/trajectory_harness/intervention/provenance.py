"""Group executions by recorded configuration when investigating a change."""

from collections import defaultdict
from collections.abc import Iterator

from trajectory_harness.observation.model import trajectory_generation
from trajectory_harness.run import TrajectoryAnalysisRun


def generation_groups(
    run: TrajectoryAnalysisRun,
) -> Iterator[tuple[dict[str, str], tuple[str, ...]]]:
    """Expose the configurations actually observed, without inferring an intervention."""
    groups: dict[tuple[tuple[str, str], ...], list[str]] = defaultdict(list)
    for path in run.result_trajectories:
        key = tuple(sorted(trajectory_generation(path).items()))
        groups[key].append(path.trajectory_id)
    for key, ids in groups.items():
        yield dict(key), tuple(ids)
