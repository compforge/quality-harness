import json

import pytest
from harness_common.report_kit.doc import Report
from spec_case import case
from trajectory_harness.evaluation.ranking import (
    RankedJob,
    RankedTrajectory,
    Ranking,
    Score,
)
from trajectory_harness.observation import ATIFJsonLoader
from trajectory_harness.observation.detector import Finding
from trajectory_harness.report.ranking import render_ranked_report


@case(
    "weighted_coverage", "An unknown measurement does not erase observed zero credit."
)
def test_components():
    unknown = Score("unknown", None, 5)
    zero = Score.measurement("time", 25, best=2, worst=20, weight=2)
    good = Score.measurement("coverage", 0.9, best=1, worst=0, weight=1)
    assert Score.combine("total", (unknown, zero, good)).value == 30
    assert Score.combine("missing", (unknown,)).value is None
    with pytest.raises(ValueError):
        Score.measurement("scale", 0, best=1, worst=1, weight=1)
    for invalid in (float("nan"), -1, 101):
        with pytest.raises(ValueError):
            Score("bad", invalid)
    with pytest.raises(ValueError):
        Score("bad", 70, 0)


def test_penalty_groups():
    costs = {"repeat": {"again": 10, "loop": 30}, "wait": {"idle": 15}}
    hits = [
        Finding(code, "warning", "observed", (str(i),))
        for i, code in enumerate(["again", "loop", "loop", "idle"])
    ]
    result = Score.penalties("patterns", hits, costs, weight=1)
    assert result.value == 55
    assert result.step_ids == ("0", "1", "2", "3")
    assert Score.penalties("patterns", [], costs, weight=1).value == 100
    assert Score.penalties("patterns", None, costs, weight=1).value is None
    with pytest.raises(ValueError):
        Score.penalties("patterns", hits, {**costs, "more": {"idle": 3}}, weight=1)


def test_job_has_independent_criteria_and_failures_have_no_score():
    a = RankedTrajectory("a", "x", "a", "success", "done", Score("quality", 80))
    b = RankedTrajectory("b", "x", "b", "success", "done", Score("quality", 20))
    c = RankedTrajectory("c", "x", "c", "failure", "failed", error_code="timeout")
    job = RankedJob.aggregate(
        "j",
        "job",
        "x",
        [(a, 2), (b, 1), (c, 1)],
        member_weight=3,
        signals=(Score("handoff", 0),),
    )
    assert job.score.value == 45
    assert job.members == ("a", "b", "c")
    Ranking("v1", "test", (a, b, c), (job,))
    with pytest.raises(ValueError, match="known members"):
        Ranking("v1", "test", (a, b), (job,))
    with pytest.raises(ValueError, match="only successful"):
        Ranking(
            "v1",
            "test",
            (RankedTrajectory("c", "x", "c", "failure", "failed", Score("bad", 0)),),
        )


def test_combined_report_preserves_identity_and_inert_text():
    sample = "</script><script>unexpected()</script>"
    records = [
        {
            "type": "meta",
            "meta": {"schema_version": "ATIF-v2.0", "document_type": "trajectories"},
        },
        {
            "type": "trajectory",
            "trajectory_id": "a",
            "trajectory": {"agent": {"name": "robot"}},
        },
        {
            "type": "step",
            "trajectory_id": "a",
            "step": {
                "source": "agent",
                "step_id": 1,
                "content": [{"type": "text", "text": sample}],
            },
        },
    ]
    paths = ATIFJsonLoader().loads("".join(json.dumps(row) + "\n" for row in records))
    ranking = Ranking(
        "test",
        "policy",
        (RankedTrajectory("a", "test", sample, "success", "done", Score("score", 77)),),
    )
    html = render_ranked_report(Report(title=sample), paths, ranking)
    assert sample not in html
    payload = json.loads(html.split('id="recordings">', 1)[1].split("</script>", 1)[0])
    assert payload["rows"][0]["rank"]["title"] == sample
    assert "ranking" in payload and "rkRanking" in html
    with pytest.raises(ValueError, match="exact set"):
        render_ranked_report(Report(title="empty"), [], ranking)
