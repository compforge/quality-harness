"""Read and write consolidated ATIF v2 NDJSON files."""

from __future__ import annotations

import json
from collections.abc import Iterable, Iterator, Sequence
from io import StringIO
from pathlib import Path
from typing import Any

from spec_case import link, spec

from trajectory_harness.observation.atif import (
    ATIF_SCHEMA_VERSION,
    DocumentContext,
    Trajectory,
)
from trajectory_harness.observation.model import trajectory_recording_id, with_recording


def _check_meta(meta: dict[str, Any]) -> None:
    if meta.get("schema_version") != ATIF_SCHEMA_VERSION:
        raise ValueError(f"unsupported ATIF schema, expected {ATIF_SCHEMA_VERSION}")
    if meta.get("document_type") != "trajectories":
        raise ValueError(
            "expected ATIF trajectories, consolidate events before analysis"
        )


def _check_paths(paths: Sequence[Trajectory]) -> None:
    last: dict[str, int] = {}
    for path in paths:
        body = path.trajectory
        if path.trajectory_id in last:
            raise ValueError(f"duplicate trajectory_id {path.trajectory_id}")
        prefix = body.first_step_id - 1 if body.first_step_id else 0
        if body.parent_steps_excluded:
            if not path.steps:
                prefix = body.parent_step_id or 0
            if last.get(body.parent_trajectory_id or "", -1) < prefix:
                raise ValueError(
                    f"{path.trajectory_id}: missing earlier Delta parent or incomplete prefix"
                )
        last[path.trajectory_id] = prefix + len(path.steps)


def _matches(preview: Any, body: Any) -> bool:
    if isinstance(preview, dict):
        return isinstance(body, dict) and all(
            key in body and _matches(value, body[key]) for key, value in preview.items()
        )
    return preview == body


def _check_manifest(context: DocumentContext, rows: dict[str, dict[str, Any]]) -> None:
    manifest = context.meta.get("manifest", {})
    if not isinstance(manifest, dict):
        raise ValueError("invalid ATIF manifest")
    sessions = {row["session_id"]: row for row in context.sessions}
    for kind, key, index in (
        ("sessions", "session_id", sessions),
        ("trajectories", "trajectory_id", rows),
    ):
        previews = manifest.get(kind, [])
        if not isinstance(previews, list):
            raise ValueError(f"invalid manifest {kind}")
        for item in previews:
            if (
                not isinstance(item, dict)
                or not isinstance(item.get(key), str)
                or not _matches(item, index.get(item[key]))
            ):
                raise ValueError(f"manifest {kind} disagree with body")


def read_atif(lines: Iterable[str]) -> list[Trajectory]:
    """Read a consolidated document without changing recording provenance."""
    document = DocumentContext()
    rows: dict[str, dict[str, Any]] = {}
    sessions = set()
    started = set()
    count = 0
    for count, line in enumerate(lines, 1):
        try:
            record = json.loads(line)
            if not isinstance(record, dict):
                raise ValueError("expected ATIF record")
            kind = record.get("type")
            sid = record.get("session_id")
            tid = record.get("trajectory_id")
            if count == 1:
                if kind != "meta" or not isinstance(record.get("meta"), dict):
                    raise ValueError("expected ATIF-v2.0 meta on line 1")
                _check_meta(record["meta"])
                document.meta = record["meta"]
            elif kind in {"meta", "event"}:
                raise ValueError(f"unexpected {kind} record")
            elif kind == "session":
                if (
                    not sid
                    or sid in sessions
                    or sid in started
                    or not isinstance(record.get("session"), dict)
                ):
                    raise ValueError("missing, duplicate or late session")
                sessions.add(sid)
                document.sessions.append(record)
            elif kind == "trajectory":
                if not tid or tid in rows or "steps" in record:
                    raise ValueError(
                        "missing or duplicate trajectory_id or embedded steps"
                    )
                started.add(sid)
                rows[tid] = {**record, "steps": []}
            elif kind == "step":
                if tid not in rows or sid != rows[tid].get("session_id"):
                    raise ValueError("unknown trajectory or mismatched step session_id")
                rows[tid]["steps"].append(record["step"])
            elif kind == "extension":
                payload = record.get("extension")
                if (
                    not isinstance(payload, dict)
                    or not payload.get("namespace")
                    or not isinstance(payload.get("data"), dict)
                ):
                    raise ValueError("invalid ATIF extension")
                document.extensions.append(record)
            elif not isinstance(kind, str):
                raise ValueError("missing record type")
            # RFC 0004 requires readers to skip unknown row types.
        except (ValueError, KeyError, TypeError) as exc:
            raise ValueError(f"ATIF line {count}: {exc}") from exc
    if not count:
        raise ValueError("missing ATIF meta")
    _check_manifest(document, rows)
    context = None if document == DocumentContext() else document
    paths = [
        Trajectory.model_validate({**row, "document": context}) for row in rows.values()
    ]
    _check_paths(paths)
    return paths


def documents(paths: Sequence[Trajectory]) -> list[list[Trajectory]]:
    """Preserve per-file session rollups, manifest and standalone extensions."""
    by_document: dict[int, list[Trajectory]] = {}
    for path in paths:
        by_document.setdefault(id(path.document), []).append(path)
    return list(by_document.values())


@spec("ATIF wire records are NDJSON, including when persisted beside a Dataset")
@link("repo://docs/domains/trajectory.md")
def atif_lines(paths: Sequence[Trajectory]) -> Iterator[str]:
    document = (paths[0].document if paths else None) or DocumentContext()
    if paths and any(p.document is not paths[0].document for p in paths):
        raise ValueError("write distinct source documents separately")
    _check_meta(document.meta)
    _check_paths(paths)
    if document.meta.get("manifest"):
        _check_manifest(
            document,
            {
                p.trajectory_id: p.model_dump(
                    mode="json", exclude_none=True, exclude={"steps"}
                )
                for p in paths
            },
        )

    def line(value: dict[str, Any]) -> str:
        return (
            json.dumps(
                value, ensure_ascii=False, allow_nan=False, separators=(",", ":")
            )
            + "\n"
        )

    yield line({"type": "meta", "meta": document.meta})
    for session in document.sessions:
        yield line(session)
    for path in paths:
        yield line(path.model_dump(mode="json", exclude_none=True, exclude={"steps"}))
        for step in path.steps:
            record = {
                "type": "step",
                "trajectory_id": path.trajectory_id,
                "step": step.model_dump(mode="json", exclude_none=True),
            }
            if path.session_id is not None:
                record["session_id"] = path.session_id
            yield line(record)
    for extension in document.extensions:
        yield line(extension)


def encode_documents(paths: Sequence[Trajectory]) -> list[str]:
    """Use the same wire codec for standalone snapshots and artifact files."""
    return ["".join(atif_lines(group)) for group in documents(paths)]


def decode_documents(values: Sequence[str]) -> list[Trajectory]:
    return [path for text in values for path in read_atif(StringIO(text))]


class ATIFJsonLoader:
    """Load consolidated trajectories, dispatching by line 1 rather than filename."""

    def load(self, source: str | Path) -> list[Trajectory]:
        path = Path(source)
        with path.open(encoding="utf-8") as stream:
            return _attribute(read_atif(stream), str(path))

    def loads(self, text: str, *, source: str = "") -> list[Trajectory]:
        return _attribute(read_atif(StringIO(text)), source)


def _attribute(paths: list[Trajectory], source: str) -> list[Trajectory]:
    if not source:
        return paths
    return [
        with_recording(p, recording_id=trajectory_recording_id(p), source=source)
        for p in paths
    ]
