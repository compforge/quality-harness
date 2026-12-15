"""Build an offline trajectory browser from consolidated ATIF documents."""

import argparse
import html
import json
import logging
from datetime import datetime
from importlib.resources import files
from pathlib import Path
from tempfile import NamedTemporaryFile

from harness_common.report_kit.graph import asset_script
from trajectory_harness.observation.atif import Trajectory
from trajectory_harness.observation.loaders.atif_json import read_atif
from trajectory_harness.observation.measurers import ModelUsageMeasurer
from trajectory_harness.observation.model import trajectory_execution
from trajectory_harness.observation.tool_calls import executions

logger = logging.getLogger(__name__)


def _summary(path: Trajectory) -> dict:
    body = path.trajectory
    fields = body.model_extra or {}
    totals = fields.get("final_metrics") or {}
    if not isinstance(totals, dict):
        raise ValueError("expected an object for final_metrics")
    usage = ModelUsageMeasurer().measure(path).measurements
    execution = trajectory_execution(path)
    duration = totals.get("total_duration_ms")
    if duration is None and execution:
        duration = execution.duration_ms
    start, end = fields.get("start_time"), fields.get("end_time")
    if duration is None and start and end:
        elapsed = datetime.fromisoformat(end) - datetime.fromisoformat(start)
        if elapsed.total_seconds() >= 0:
            duration = elapsed.total_seconds() * 1000
    return {
        "duration": duration,
        "status": body.status or (execution.outcome if execution else None),
        "input": totals.get("total_input_tokens", usage.get("input_tokens")),
        "output": totals.get("total_output_tokens", usage.get("output_tokens")),
        "cache": totals.get(
            "total_cache_read_tokens", usage.get("cached_input_tokens")
        ),
        "models": totals.get("total_llm_calls", usage.get("model_call_count")),
        "tools": sum(1 for _ in executions(path.steps)),
    }


def _document(source: Path, name: str) -> list[dict]:
    with source.open(encoding="utf-8") as stream:
        paths = read_atif(stream)
    return [_record(path, name) for path in paths]


def _record(path: Trajectory, name: str) -> dict:
    return {
        "file": name,
        "summary": _summary(path),
        **path.model_dump(mode="json", exclude_none=True),
    }


def render_viewer(source: Path) -> str:
    """Render a file or a directory without constructing a Dataset or running judges."""
    rows = []
    skipped = []
    directory = source.is_dir()
    inputs = sorted(source.rglob("*.jsonl")) if directory else [source]
    for path in inputs:
        name = path.relative_to(source).as_posix() if directory else path.name
        try:
            entries = _document(path, name)
            if not entries:
                raise ValueError("no trajectories")
        except (OSError, ValueError, TypeError) as error:
            if not directory:
                raise
            logger.warning("Skipped %s: %s", name, str(error).splitlines()[0])
            skipped.append(name)
            continue
        rows.extend(entries)
    if not rows:
        raise ValueError(f"No readable ATIF v2 trajectories in {source}")

    return _page({"rows": rows, "skipped": skipped})


def _page(data: dict, *, title: str = "Trajectory viewer") -> str:
    # +spec=Keep recorded text inert even when it contains HTML script delimiters.
    payload = json.dumps(data, ensure_ascii=False, allow_nan=False).replace(
        "<", "\\u003c"
    )
    style = (
        files("harness_common.report_kit")
        .joinpath("assets/trajectory/style.css")
        .read_text()
    )
    scripts = ""
    language = "en"
    if "ranking" in data:
        language = "zh-CN"
        style += (
            files("harness_common.report_kit")
            .joinpath("assets/trajectory/ranking.css")
            .read_text()
        )
        scripts = asset_script("trajectory/ranking.js")
    return (
        f'<!doctype html><html lang="{language}"><head><meta charset="utf-8">'
        '<meta name="viewport" content="width=device-width,initial-scale=1">'
        f"<title>{html.escape(title)}</title><style>body{{margin:0}}{style}</style></head>"
        '<body><main id="trajectories"></main>'
        f'<script type="application/json" id="recordings">{payload}</script>'
        + scripts
        + asset_script("trajectory/view.js")
        + "<script>rkTrajectory(document.getElementById('trajectories'),"
        "JSON.parse(document.getElementById('recordings').textContent));</script></body></html>"
    )


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "source", type=Path, help="ATIF v2 file or directory of *.jsonl files"
    )
    parser.add_argument(
        "-o", "--output", type=Path, default=Path("trajectory-viewer.html")
    )
    args = parser.parse_args()
    target = args.output
    if (
        target.suffix.lower() not in {".html", ".htm"}
        or target.resolve() == args.source.resolve()
    ):
        parser.error("choose a separate .html output file")
    try:
        html = render_viewer(args.source)
        output = NamedTemporaryFile(dir=target.parent, delete=False)
        temporary = Path(output.name)
        try:
            with output:
                output.write(html.encode())
            temporary.replace(target)
        finally:
            temporary.unlink(missing_ok=True)
    except (OSError, ValueError, TypeError) as error:
        parser.error(str(error))
    print(target)
