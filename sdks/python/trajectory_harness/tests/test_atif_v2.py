"""Harbor RFC 0004 consolidated wire and storage contracts."""

import json
from pathlib import Path

import pytest
from spec_case import case, link

from trajectory_harness import TrajectoryDataset
from trajectory_harness.build import DatasetBuildResult, DatasetBuildSummary
from trajectory_harness.observation import ATIFJsonLoader, atif_lines, session_views
from trajectory_harness.report.viewer import render_viewer
from trajectory_harness.runio import load_dataset_artifact, write_dataset_artifact


def document(*rows):
    return "".join(json.dumps(row) + "\n" for row in rows)


META = {
    "type": "meta",
    "meta": {"schema_version": "ATIF-v2.0", "document_type": "trajectories"},
}
SESSION = {"type": "session", "session_id": "s", "session": {"title": "demo"}}


def trajectory(identity="root", **body):
    return {
        "type": "trajectory",
        "trajectory_id": identity,
        "session_id": "s",
        "trajectory": {"agent": {"name": "worker"}, **body},
    }


def step(index, identity="root", **fields):
    return {
        "type": "step",
        "trajectory_id": identity,
        "session_id": "s",
        "step": {"source": "agent", "step_id": index, **fields},
    }


@case(
    "atif_delta",
    "Interleaved branch steps retain IDs, media, session and extension evidence",
)
@link("repo://docs/domains/trajectory.md")
def test_interleaved_delta_roundtrip(tmp_path: Path):
    parts = [
        {"type": "text", "text": "sample"},
        {
            "type": "audio",
            "source": {
                "media_type": "audio/wav",
                "uri": "sample.wav",
                "duration_sec": 1.5,
            },
        },
        {"type": "image", "source": {"media_type": "image/png", "uri": "frame.png"}},
    ]
    annotation = {
        "type": "extension",
        "session_id": "s",
        "extension": {"namespace": "org.example.audit", "data": {"note": "review"}},
    }
    header = {
        "type": "meta",
        "meta": {**META["meta"], "manifest": {"sessions": [SESSION]}, "future": 1},
    }
    rows = [
        header,
        SESSION,
        trajectory(step_count=2),
        trajectory(
            "branch",
            parent_trajectory_id="root",
            parent_steps_excluded=True,
            first_step_id=2,
            step_count=1,
        ),
        step(1, source="user", content=parts),
        step(2, "branch"),
        step(2),
        annotation,
    ]
    loaded = ATIFJsonLoader().loads(document(*rows))
    assert [s.step_id for s in loaded[1].steps] == [2]
    assert len(session_views(loaded)) == 1
    assert session_views(loaded)[0].nodes[0].content == parts
    build = DatasetBuildResult(
        TrajectoryDataset("sample", "1", tuple(loaded)), DatasetBuildSummary()
    )
    write_dataset_artifact(tmp_path, build)
    restored = load_dataset_artifact(tmp_path)
    assert restored == build
    assert TrajectoryDataset.from_dict(build.dataset.to_dict()) == build.dataset
    saved = [json.loads(line) for line in atif_lines(restored.dataset.trajectories)]
    assert saved == [rows[i] for i in (0, 1, 2, 4, 6, 3, 5, 7)]


@pytest.mark.parametrize(
    "rows",
    [
        [],
        [{"schema_version": "ATIF-v1.8", "steps": []}],
        [
            {
                "type": "meta",
                "meta": {
                    "schema_version": "ATIF-v1.8",
                    "document_type": "trajectories",
                },
            }
        ],
        [
            {
                "type": "meta",
                "meta": {"schema_version": "ATIF-v2.0", "document_type": "events"},
            }
        ],
        [META, META],
        [META, step(1)],
        [META, trajectory(), SESSION],
        [META, trajectory(), trajectory()],
        [META, trajectory(), step(2)],
        [META, trajectory(), {**step(1), "session_id": "other"}],
        [META, trajectory(step_count=1)],
        [META, trajectory(parent_steps_excluded=True, parent_trajectory_id="missing")],
        [
            META,
            trajectory(),
            trajectory(
                "child",
                parent_steps_excluded=True,
                parent_trajectory_id="root",
                first_step_id=3,
            ),
            step(3, "child"),
        ],
        [
            META,
            trajectory(),
            step(
                1,
                metrics={
                    "input_tokens": 2,
                    "cache_read_tokens": 1,
                    "cache_write_tokens": 2,
                },
            ),
        ],
        [
            META,
            trajectory(),
            step(1, content=[{"type": "audio", "source": {"uri": "a"}}]),
        ],
        [
            META,
            trajectory(),
            step(1, content=[{"type": "action", "action_id": "unknown"}]),
        ],
        [
            META,
            trajectory(),
            step(1, actions=[{"action_id": "a", "name": "run"}]),
            step(2, actions=[{"action_id": "a", "name": "run"}]),
        ],
    ],
)
def test_invalid_or_unconsolidated_input(rows):
    with pytest.raises(ValueError):
        ATIFJsonLoader().loads(document(*rows))


def test_unknown_record_and_sessionless_root():
    row = trajectory()
    del row["session_id"]
    paths = ATIFJsonLoader().loads(document(META, {"type": "future"}, row))
    assert session_views(paths) == ()
    assert len(paths) == 1


def test_separate_source_documents_share_session_without_merging_file_metadata(
    tmp_path,
):
    paths = [
        ATIFJsonLoader().loads(document(META, SESSION, trajectory(key)))[0]
        for key in ("left", "right")
    ]
    build = DatasetBuildResult(
        TrajectoryDataset("pair", "1", tuple(paths)), DatasetBuildSummary()
    )
    write_dataset_artifact(tmp_path, build)
    assert len(list(tmp_path.glob("*.atif.jsonl"))) == 2
    assert load_dataset_artifact(tmp_path) == build


def test_manifest_is_a_preview_of_the_body():
    meta = {
        "type": "meta",
        "meta": {
            **META["meta"],
            "manifest": {"trajectories": [trajectory(status="failed")]},
        },
    }
    with pytest.raises(ValueError, match="manifest"):
        ATIFJsonLoader().loads(document(meta, trajectory(status="completed")))


def test_unknown_ledger_outcome_cannot_pass_tool_evaluation():
    from trajectory_harness.evaluation.evaluators import ToolSuccessEvaluator

    action = {
        "action_id": "a",
        "name": "run",
        "end_time": "2026-01-01T00:00:00Z",
        "extensions": {
            "org.compforge.agent-ledger": {
                "id": "a",
                "kind": "tool_call",
                "status": "outcome_unknown",
            }
        },
    }
    path = ATIFJsonLoader().loads(
        document(META, trajectory(), step(1, actions=[action]))
    )[0]
    assert ToolSuccessEvaluator().evaluate(path).status == "not_applicable"
    assert session_views([path])[0].nodes[-1].status == "outcome_unknown"


def test_action_duration_and_retries_are_independent_of_inference_time():
    from trajectory_harness.observation.measurers import (
        RetryUsageMeasurer,
        ToolUsageMeasurer,
    )

    first = {
        "action_id": "a",
        "name": "read",
        "errored": True,
        "start_time": "2026-01-01T00:00:00Z",
        "end_time": "2026-01-01T00:00:00.025Z",
    }
    second = {"action_id": "b", "name": "read", "output": []}
    path = ATIFJsonLoader().loads(
        document(
            META,
            trajectory(),
            step(1, metrics={"duration_ms": 300}, actions=[first]),
            step(2, metrics={"duration_ms": 400}, actions=[second]),
        )
    )[0]
    assert ToolUsageMeasurer().measure(path).measurements["tool_duration_ms"] == 25
    stats = RetryUsageMeasurer().measure(path).measurements
    assert stats["failed_tool_call_count"] == stats["recovered_retry_count"] == 1


@case(
    "atif_viewer", "Offline reports scope IDs by file and keep recorded content inert"
)
@link("repo://docs/domains/trajectory.md")
def test_viewer_directory(tmp_path: Path):
    text = "</script><script>window.unsafe = true</script>"
    recording = document(
        META,
        SESSION,
        trajectory(final_metrics={"total_duration_ms": 0}),
        step(1, metrics={"input_tokens": 0}, content=[{"type": "text", "text": text}]),
    )
    (tmp_path / "day").mkdir()
    for name in ("a.jsonl", "day/a.jsonl"):
        (tmp_path / name).write_text(recording)
    bad = tmp_path / "bad.jsonl"
    bad.write_text("not an ATIF recording")
    html = render_viewer(tmp_path)
    assert text not in html
    payload = json.loads(html.split('id="recordings">', 1)[1].split("</script>", 1)[0])
    assert payload["skipped"] == ["bad.jsonl"]
    assert [(row["file"], row["trajectory_id"]) for row in payload["rows"]] == [
        ("a.jsonl", "root"),
        ("day/a.jsonl", "root"),
    ]
    row = payload["rows"][0]
    assert row["steps"][0]["content"][0]["text"] == text
    assert row["summary"]["duration"] == row["summary"]["input"] == 0
    assert row["summary"]["output"] is None
    with pytest.raises(ValueError):
        render_viewer(bad)
