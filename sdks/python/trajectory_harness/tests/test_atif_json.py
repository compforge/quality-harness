from __future__ import annotations

from trajectory_harness.evaluation.evaluators import ToolSuccessEvaluator
from trajectory_harness.observation import (
    Action,
    Agent,
    ATIFJsonLoader,
    ContentPart,
    Step,
    StepMetrics,
    Trajectory,
    TrajectoryMetadata,
    atif_lines,
)
from trajectory_harness.observation.detectors import RepeatedToolCallDetector
from trajectory_harness.observation.measurers import (
    ModelUsageMeasurer,
    ToolUsageMeasurer,
)


def _trajectory() -> Trajectory:
    def read(i):
        return Action(
            action_id=f"call-{i}",
            name="read_file",
            arguments={"path": "README.md"},
            output=[ContentPart(type="text", text="Project documentation")],
        )

    return Trajectory(
        trajectory_id="trajectory-1",
        session_id="session-1",
        trajectory=TrajectoryMetadata(
            agent=Agent(name="reviewer", version="1.2.3", model={"name": "gpt-5"})
        ),
        steps=[
            Step(
                step_id=1,
                source="user",
                content=[ContentPart(type="text", text="Review the repository.")],
            ),
            Step(
                step_id=2,
                source="agent",
                actions=[read(1)],
                metrics=StepMetrics(
                    input_tokens=100, output_tokens=20, cache_read_tokens=40
                ),
            ),
            Step(step_id=3, source="agent", actions=[read(2)]),
        ],
    )


def test_native_atif_loads_without_quality_harness_extension() -> None:
    loaded = ATIFJsonLoader().loads("".join(atif_lines([_trajectory()])))[0]

    assert loaded == _trajectory()
    usage = ModelUsageMeasurer().measure(loaded)
    assert usage.measurements["total_tokens"] == 120
    assert usage.measurements["cached_input_tokens"] == 40
    finding = RepeatedToolCallDetector().detect(loaded).findings[0]
    assert finding.step_ids == ("3",)
    tools = ToolUsageMeasurer().measure(loaded)
    assert tools.measurements["tool_call_count"] == 2
    assert tools.measurements["result_reported_call_count"] == 2
    assert ToolSuccessEvaluator().evaluate(loaded).verdict == "pass"


def test_quality_harness_extension_roundtrip() -> None:
    from trajectory_harness import TrajectoryDataset
    from trajectory_harness.observation.model import (
        Failure,
        make_atif_step,
        make_atif_trajectory,
        step_failure,
        step_operation,
        trajectory_recording_id,
    )

    step = make_atif_step(
        step_id=1,
        operation="review",
        failure=Failure(kind="llm", phase="routing", error_type="timeout"),
        extensions={"org.example.producer": {"keep": True}},
    )
    trajectory = make_atif_trajectory(
        trajectory_id="review",
        steps=[step],
        recording_id="recording",
    )
    dataset = TrajectoryDataset(
        dataset_id="extension", version="1", trajectories=(trajectory,)
    )
    encoded = dataset.to_dict()
    document = trajectory.model_dump(mode="json", exclude_none=True)
    assert document["trajectory"]["extensions"] == {
        "org.compforge.quality-harness": {
            "recording": {"id": "recording", "source": ""},
        }
    }
    assert (
        document["steps"][0]["extensions"]["org.compforge.quality-harness"]["failure"][
            "error_type"
        ]
        == "timeout"
    )
    assert document["steps"][0]["extensions"]["org.example.producer"] == {"keep": True}
    restored = TrajectoryDataset.from_dict(encoded).trajectories[0]
    assert trajectory_recording_id(restored) == "recording"
    assert step_operation(restored.steps[0]) == "review"
    assert step_failure(restored.steps[0]).error_type == "timeout"


def test_shared_view_preserves_atif_evidence_without_inventing_requests():
    from agent_ledger.observation import (
        Input,
        ModelCall,
        Operation,
    )
    from agent_ledger.observation import (
        ToolCall as SharedTool,
    )

    from trajectory_harness.observation.session_view import session_views

    trajectory = _trajectory()
    before = trajectory.model_dump_json()
    document = session_views([trajectory])[0]
    items = document.nodes
    assert isinstance(items[0], Input)
    models = [n for n in items if isinstance(n, ModelCall)]
    tools = [n for n in items if isinstance(n, SharedTool)]
    assert len(models) == 2 and len(tools) == 2
    assert models[0].request is None
    assert models[0].response.usage.input_tokens == 100
    assert tools[0].model_call_id == models[0].id
    assert tools[0].response.output[0]["text"] == "Project documentation"
    assert document.issues and "exact model request unavailable" in document.issues[0]
    assert trajectory.model_dump_json() == before
    unobserved = trajectory.model_copy(deep=True)
    unobserved.steps[1].actions[0].output = None
    projected = session_views([unobserved])[0]
    assert any(
        isinstance(n, Operation) and n.operation == "tool_proposal"
        for n in projected.nodes
    )
    assert len([n for n in projected.nodes if isinstance(n, SharedTool)]) == 1


def test_parallel_actions_have_independent_outcomes():
    from agent_ledger.observation import ToolCall

    from trajectory_harness.observation import session_views

    path = _trajectory()
    step = path.steps[1]
    step.actions.append(
        Action(action_id="third", name="read_file", error={"code": "missing"})
    )
    result = ToolUsageMeasurer().measure(path)
    assert result.measurements["tool_call_count"] == 3
    assert result.measurements["failed_tool_call_count"] == 1
    assert ToolSuccessEvaluator().evaluate(path).score == 0.667
    tools = [n for n in session_views([path])[0].nodes if isinstance(n, ToolCall)]
    assert tools[0].model_call_id == tools[1].model_call_id
    assert tools[1].response.error.type == "missing"
