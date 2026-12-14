"""Analysis view of tool calls embedded in ATIF steps."""

from __future__ import annotations

import json
from dataclasses import dataclass
from datetime import datetime
from typing import Any, Iterator, Sequence

from trajectory_harness.observation._steps import is_compact_step
from trajectory_harness.observation.atif import Action, Step, Trajectory
from trajectory_harness.observation.model import (
    recorded_step_duration_ms,
    step_failure,
    step_input_messages,
    step_name,
    step_operation,
    step_output_messages,
    step_start_ms,
    step_status,
)


@dataclass(frozen=True, slots=True)
class ToolCall:
    step: Step
    name: str
    arguments: Any
    action: Action | None = None

    @property
    def failed(self) -> bool:
        if self.action and self.action.failed:
            return True
        return step_failure(self.step) is not None or step_status(self.step) == "error"

    @property
    def output_bytes(self) -> int | None:
        if self.action and self.action.output is not None:
            data = [
                part.model_dump(mode="json", exclude_none=True)
                for part in self.action.output
            ]
        elif self.action is None and step_output_messages(self.step):
            data = list(step_output_messages(self.step))
        else:
            return None
        return len(
            json.dumps(
                data, ensure_ascii=False, sort_keys=True, separators=(",", ":")
            ).encode()
        )

    @property
    def start_ms(self) -> float:
        if self.action and self.action.start_time:
            return datetime.fromisoformat(self.action.start_time).timestamp() * 1000
        return step_start_ms(self.step)

    @property
    def duration_ms(self) -> float | None:
        if self.action and self.action.start_time and self.action.end_time:
            delta = datetime.fromisoformat(
                self.action.end_time
            ) - datetime.fromisoformat(self.action.start_time)
            return delta.total_seconds() * 1000 if delta.total_seconds() >= 0 else None
        # An inference duration cannot be charged to each parallel action.
        if (
            step_operation(self.step) == "execute_tool"
            and len(self.step.actions or ()) <= 1
        ):
            return recorded_step_duration_ms(self.step)
        return None

    @property
    def signature(self) -> tuple[str, str]:
        return (
            self.name,
            json.dumps(self.arguments, sort_keys=True, ensure_ascii=False),
        )


@dataclass(frozen=True, slots=True)
class ToolRetryTransition:
    """A failed tool call and the next call to the same tool."""

    failed: ToolCall
    retry: ToolCall

    @property
    def arguments_changed(self) -> bool:
        return self.failed.signature != self.retry.signature

    @property
    def recovered(self) -> bool:
        return not self.retry.failed


def tool_calls(steps: Sequence[Step]) -> tuple[ToolCall, ...]:
    """Return executed calls when available, otherwise model-requested calls."""

    native = [s for s in steps if not s.original_trajectory_id]
    selected = [s for s in native if s.actions or step_operation(s) == "execute_tool"]
    return tuple(
        call
        for step in selected or native
        for call in _calls_in_step(step, prefer_input=bool(selected))
    )


def tool_call_segments(trajectory: Trajectory) -> Iterator[tuple[ToolCall, ...]]:
    """Keep repeated action sequences within one recorded interaction."""
    steps = []
    for step in trajectory.steps:
        if (
            (step.source != "agent" and not step.actions)
            or step.original_trajectory_id
            or is_compact_step(step)
        ):
            if steps:
                yield tool_calls(steps)
                steps = []
        else:
            steps.append(step)
    if steps:
        yield tool_calls(steps)


def tool_names(step: Step) -> tuple[str, ...]:
    return tuple(call.name for call in _calls_in_step(step, prefer_input=True))


def executions(steps: Sequence[Step]) -> Iterator[ToolCall]:
    """Yield one sample per execution, retaining the original Step as evidence."""
    for step in steps:
        if step.original_trajectory_id:
            continue
        explicit = step_operation(step) == "execute_tool"
        if step.actions:
            for call in _calls_in_step(step, prefer_input=True):
                if explicit or (call.action and call.action.observed):
                    yield call
        elif explicit:
            yield ToolCall(step=step, name=step_name(step), arguments=None)


def tool_retry_transitions(steps: Sequence[Step]) -> tuple[ToolRetryTransition, ...]:
    """Pair each failed tool call with the next call to the same tool, if any."""

    calls = tool_calls(steps)
    transitions = []
    for index, failed in enumerate(calls):
        if not failed.failed:
            continue
        retry = next(
            (
                candidate
                for candidate in calls[index + 1 :]
                if candidate.name == failed.name
                and candidate.step.step_id != failed.step.step_id
            ),
            None,
        )
        if retry is not None:
            transitions.append(ToolRetryTransition(failed=failed, retry=retry))
    return tuple(transitions)


def _calls_in_step(step: Step, *, prefer_input: bool) -> tuple[ToolCall, ...]:
    if step.actions:
        return tuple(
            ToolCall(step=step, name=call.name, arguments=call.arguments, action=call)
            for call in step.actions
            if call.type in (None, "tool")
        )
    messages = step_input_messages(step) if prefer_input else step_output_messages(step)
    calls = []
    for message in messages:
        for part in message.get("parts", []):
            if part.get("type") != "tool_call":
                continue
            calls.append(
                ToolCall(
                    step=step,
                    name=str(part.get("name") or ""),
                    arguments=part.get("arguments"),
                )
            )
    return tuple(calls)
