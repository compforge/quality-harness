"""Consolidated Harbor RFC 0004 records. Keep unconsumed draft fields intact."""

from __future__ import annotations

from typing import Any, Literal, Self

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    NonNegativeInt,
    PositiveInt,
    model_validator,
)

ATIF_SCHEMA_VERSION = "ATIF-v2.0"
LEDGER_EXTENSION = "org.compforge.agent-ledger"
QUALITY_HARNESS_EXTENSION = "org.compforge.quality-harness"
Object = dict[str, Any]


class Payload(BaseModel):
    model_config = ConfigDict(extra="allow", allow_inf_nan=False)
    extensions: dict[str, Object] | None = None


class ModelMetadata(Payload):
    name: str | None = None


class Agent(Payload):
    name: str = Field(min_length=1)
    version: str | None = None
    model: ModelMetadata | None = None


class ContentPart(Payload):
    type: Literal[
        "text", "reasoning", "data", "action", "image", "audio", "video", "document"
    ]
    text: str | None = None
    reasoning: Object | None = None
    data: Object | None = None
    action_id: str | None = None
    source: Object | None = None

    @model_validator(mode="after")
    def check_payload(self) -> Self:
        key = {
            "action": "action_id",
            "image": "source",
            "audio": "source",
            "video": "source",
            "document": "source",
        }.get(self.type, self.type)
        if [
            k
            for k in ("text", "reasoning", "data", "action_id", "source")
            if getattr(self, k) is not None
        ] != [key]:
            raise ValueError("ATIF content must have exactly one matching payload")
        if self.source is not None and (
            not self.source.get("media_type")
            or not (self.source.get("digest") or self.source.get("uri"))
        ):
            raise ValueError("media requires media_type and digest or uri")
        return self


class StepMetrics(Payload):
    input_tokens: NonNegativeInt | None = None
    output_tokens: NonNegativeInt | None = None
    cache_read_tokens: NonNegativeInt | None = None
    cache_write_tokens: NonNegativeInt | None = None
    reasoning_tokens: NonNegativeInt | None = None
    duration_ms: float | None = Field(default=None, ge=0)

    @model_validator(mode="after")
    def inclusive_totals(self) -> Self:
        if self.cache_read_tokens is not None or self.cache_write_tokens is not None:
            if self.input_tokens is None or self.input_tokens < (
                self.cache_read_tokens or 0
            ) + (self.cache_write_tokens or 0):
                raise ValueError("input_tokens must include cache reads and writes")
        if self.reasoning_tokens is not None and (
            self.output_tokens is None or self.output_tokens < self.reasoning_tokens
        ):
            raise ValueError("output_tokens must include reasoning_tokens")
        return self


class Action(Payload):
    action_id: str = Field(min_length=1)
    name: str = Field(min_length=1)
    type: str | None = None
    arguments: Object | None = None
    output: list[ContentPart] | None = None
    error: Object | None = None
    errored: bool | None = None
    start_time: str | None = None
    end_time: str | None = None
    metrics: StepMetrics | None = None

    @model_validator(mode="after")
    def check_output(self) -> Self:
        if any(part.type == "action" for part in self.output or ()):
            raise ValueError("action markers cannot occur in action output")
        return self

    @property
    def failed(self) -> bool:
        return self.error is not None or bool(self.errored)

    @property
    def observed(self) -> bool:
        status = (self.extensions or {}).get(LEDGER_EXTENSION, {}).get("status")
        if status in {"outcome_unknown", "cancelled", "running"}:
            return False
        return (
            self.output is not None
            or self.failed
            or self.end_time is not None
            or status == "completed"
        )


class Step(Payload):
    step_id: PositiveInt
    source: Literal["user", "system", "agent"]
    original_trajectory_id: str | None = None
    model: ModelMetadata | None = None
    content: list[ContentPart] | None = None
    actions: list[Action] | None = None
    metrics: StepMetrics | None = None
    compaction: Object | None = None
    error: Object | None = None
    stop_reason: str | None = None
    start_time: str | None = None
    end_time: str | None = None

    @model_validator(mode="after")
    def check_actions(self) -> Self:
        ids = {a.action_id for a in self.actions or ()}
        if any(
            p.type == "action" and p.action_id not in ids for p in self.content or ()
        ):
            raise ValueError("unknown action_id in step content")
        return self


class TrajectoryMetadata(Payload):
    agent: Agent
    step_count: NonNegativeInt | None = None
    first_step_id: PositiveInt | None = None
    parent_trajectory_id: str | None = None
    parent_steps_excluded: bool | None = None
    parent_step_id: NonNegativeInt | None = None
    status: str | None = None
    error: Object | None = None


class DocumentContext(BaseModel):
    """Shared by all paths from a document, including after recording attribution."""

    meta: Object = Field(
        default_factory=lambda: {
            "schema_version": ATIF_SCHEMA_VERSION,
            "document_type": "trajectories",
        }
    )
    sessions: list[Object] = Field(default_factory=list)
    extensions: list[Object] = Field(default_factory=list)


class Trajectory(BaseModel):
    """RFC 0004 TrajectoryWithSteps. Only the NDJSON codec emits wire records."""

    model_config = ConfigDict(extra="forbid")
    type: Literal["trajectory"] = "trajectory"
    trajectory_id: str = Field(min_length=1)
    session_id: str | None = None
    trajectory: TrajectoryMetadata
    steps: list[Step]
    document: DocumentContext | None = Field(default=None, exclude=True)

    @model_validator(mode="after")
    def check_path(self) -> Self:
        body = self.trajectory
        if body.step_count is not None and len(self.steps) != body.step_count:
            raise ValueError(f"{self.trajectory_id}: step_count mismatch")
        first = body.first_step_id or 1
        if not body.parent_steps_excluded and first != 1:
            raise ValueError("self-contained trajectory must start with step_id 1")
        if not self.steps and body.first_step_id is not None:
            raise ValueError("empty trajectory cannot set first_step_id")
        seen: set[str] = set()
        for index, step in enumerate(self.steps, first):
            if step.step_id != index:
                raise ValueError(f"{self.trajectory_id}: expected step_id {index}")
            for action in step.actions or ():
                if action.action_id in seen:
                    raise ValueError(
                        f"{self.trajectory_id}: duplicate action_id {action.action_id}"
                    )
                seen.add(action.action_id)
        return self
