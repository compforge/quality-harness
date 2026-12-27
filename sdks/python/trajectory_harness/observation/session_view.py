"""Project consolidated ATIF v2 evidence without reconstructing missing calls."""

from __future__ import annotations

from collections.abc import Sequence
from urllib.parse import quote

from agent_ledger.common import (
    CallError,
    CallRequest,
    CallResponse,
    Model,
    SessionRef,
    Usage,
)
from agent_ledger.observation import (
    Input,
    ModelCall,
    Operation,
    SessionView,
    SourceRef,
    ToolCall,
)
from spec_case import link, spec

from trajectory_harness.observation.atif import LEDGER_EXTENSION, Step, Trajectory
from trajectory_harness.observation.measurers._tokens import MODEL_OPERATIONS
from trajectory_harness.observation.model import (
    step_failure,
    step_input_messages,
    step_name,
    step_operation,
    step_status,
    trajectory_execution,
    trajectory_source,
)


def _request(step: Step) -> CallRequest | None:
    recorded = (step.extensions or {}).get(LEDGER_EXTENSION, {}).get("request")
    if recorded is not None:
        return CallRequest.model_validate(recorded)
    messages = step_input_messages(step)
    return CallRequest(input={"messages": list(messages)}) if messages else None


def _response(path: Trajectory, step: Step) -> CallResponse | None:
    node = (step.extensions or {}).get(LEDGER_EXTENSION, {})
    if node.get("kind") == "model_call":
        return (
            CallResponse.model_validate(node["response"])
            if "response" in node
            else None
        )
    model = step.model or path.trajectory.agent.model
    metrics = step.metrics
    usage = (
        Usage(
            input_tokens=metrics.input_tokens,
            output_tokens=metrics.output_tokens,
            cache_read_input_tokens=metrics.cache_read_tokens,
            cache_write_input_tokens=metrics.cache_write_tokens,
        )
        if metrics
        else None
    )
    failure = step_failure(step)
    return CallResponse(
        output={
            "content": [
                p.model_dump(mode="json", exclude_none=True) for p in step.content or ()
            ]
        },
        model=Model(id=model.name) if model and model.name else None,
        usage=usage,
        error=CallError(
            type=failure.error_type or failure.kind, message=failure.message
        )
        if failure
        else None,
    )


@spec(
    "Project explicit session IDs and preserve action ownership without guessing model inputs"
)
@link("repo://docs/domains/session.md")
def session_views(trajectories: Sequence[Trajectory]) -> tuple[SessionView, ...]:
    grouped: dict[str, SessionView] = {}
    for path in trajectories:
        if not path.session_id:
            continue
        ref = SessionRef(source="atif", id=path.session_id)
        view = grouped.setdefault(ref.id, SessionView(session=ref, nodes=[]))
        identity = quote(path.trajectory_id, safe="")
        run_id = f"atif:{identity}"
        execution = trajectory_execution(path)
        view.attributes.setdefault("atif_trajectories", {})[identity] = {
            **path.trajectory.model_dump(mode="json", exclude_none=True),
            "trajectory_id": path.trajectory_id,
            "source": trajectory_source(path),
            "execution": execution.to_dict() if execution else None,
        }
        for step in path.steps:
            native = step.model_dump(mode="json", exclude_none=True)
            base = dict(
                id=f"{run_id}:step:{step.step_id}",
                name=step_name(step),
                run_id=path.trajectory_id,
                evidence=[
                    SourceRef(source="atif-step", id=str(step.step_id), uri=run_id)
                ],
                attributes={"atif": native},
            )
            status = (step.extensions or {}).get(LEDGER_EXTENSION, {}).get(
                "status"
            ) or step_status(step)
            status = {
                "ok": "completed",
                "success": "completed",
                "tools": "completed",
                "error": "failed",
                "failure": "failed",
                "canceled": "cancelled",
                "timeout": "failed",
            }.get(status, status)
            if status in {
                "running",
                "completed",
                "failed",
                "cancelled",
                "outcome_unknown",
            }:
                base["status"] = status
            owner = None
            if step.source == "user":
                view.nodes.append(Input(**base, content=native.get("content")))
            elif step.source == "agent" and step_operation(step) in MODEL_OPERATIONS:
                request = _request(step)
                if request is None:
                    view.issues.append(f"{base['id']}: exact model request unavailable")
                view.nodes.append(
                    ModelCall(**base, request=request, response=_response(path, step))
                )
                owner = base["id"]
            else:
                view.nodes.append(
                    Operation(**base, operation=step_operation(step), data=native)
                )
            for action in step.actions or ():
                if action.type not in (None, "tool"):
                    continue
                payload = action.model_dump(mode="json", exclude_none=True)
                facts = dict(
                    id=f"{base['id']}:tool:{quote(action.action_id, safe='')}",
                    name=action.name,
                    evidence=base["evidence"],
                    attributes={"atif_action": payload},
                    run_id=path.trajectory_id,
                )
                ledger = (action.extensions or {}).get(LEDGER_EXTENSION)
                if ledger is not None and ledger.get("kind") == "tool_call":
                    recorded = ToolCall.model_validate(ledger)
                    view.nodes.append(
                        recorded.model_copy(update={**facts, "model_call_id": owner})
                    )
                elif not action.observed and step_operation(step) != "execute_tool":
                    view.nodes.append(
                        Operation(**facts, operation="tool_proposal", data=payload)
                    )
                    view.issues.append(f"{facts['id']}: tool execution not observed")
                else:
                    error = action.error or {}
                    view.nodes.append(
                        ToolCall(
                            **facts,
                            tool_call_id=action.action_id,
                            model_call_id=owner,
                            status="failed" if action.failed else "completed",
                            request=CallRequest(
                                tool_name=action.name, input=action.arguments
                            ),
                            response=CallResponse(
                                output=payload.get("output"),
                                error=CallError(
                                    type=error.get("code") or "tool",
                                    message=error.get("message") or "",
                                )
                                if action.failed
                                else None,
                            ),
                        )
                    )
    return tuple(
        SessionView.model_validate(view.model_dump(mode="json")).model_copy(deep=True)
        for view in grouped.values()
    )
