"""Combine a prepared report, explicit domain scores and its ATIF evidence."""

from collections.abc import Sequence
from dataclasses import asdict

from harness_common.report_kit import render_html
from harness_common.report_kit.doc import Report
from trajectory_harness.evaluation.ranking import Ranking
from trajectory_harness.observation.atif import Trajectory
from trajectory_harness.report.viewer import _page, _record


def render_ranked_report(
    document: Report, paths: Sequence[Trajectory], ranking: Ranking
) -> str:
    """Render an offline report from one dataset with globally unique trajectory IDs."""
    index = {path.trajectory_id: path for path in paths}
    if len(index) != len(paths) or set(index) != {
        r.trajectory_id for r in ranking.trajectories
    }:
        raise ValueError("ranking must cover the exact set of trajectories")
    rows = []
    for item in ranking.trajectories:
        path = index[item.trajectory_id]
        rows.append(
            {
                **_record(path, path.session_id or path.trajectory_id),
                "rank": asdict(item),
            }
        )
    return _page(
        {
            "rows": rows,
            "ranking": {
                "title": document.title,
                "policy": ranking.policy,
                "description": ranking.description,
                "jobs": [asdict(job) for job in ranking.jobs],
                "report": render_html(document),
            },
        },
        title=document.title,
    )
