"""Smells are observed patterns, with declared evidence and no implicit verdict."""

from dataclasses import dataclass, replace

import pytest
from spec_case import case, link

from trajectory_harness import TrajectoryAnalysisRunner, TrajectoryDataset
from trajectory_harness.observation import (
    Action,
    ContentPart,
    DetectionResult,
    DetectorSpec,
    Finding,
    Smell,
    detect,
)
from trajectory_harness.observation.detectors import (
    RepeatedToolObservationDetector,
    TextRepetitionDetector,
    ToolCallLoopDetector,
)
from trajectory_harness.observation.model import make_atif_step as step
from trajectory_harness.observation.model import make_atif_trajectory
from trajectory_harness.observation.smells import TEXT_REPETITION, TOOL_CALL_LOOP


def trajectory(*steps):
    for index, item in enumerate(steps):
        for i, action in enumerate(item.actions or ()):
            action.action_id = f"call-{index}-{i}"
    return make_atif_trajectory(trajectory_id="sample", steps=steps)


def batch(*paths):
    return step(
        step_id=1,
        actions=[
            Action(action_id=f"call-{i}", name="read", arguments={"path": path})
            for i, path in enumerate(paths)
        ],
    )


@case("tool_cycle", "Collect the original and repeated calls once per contiguous loop")
@link("repo://docs/domains/trajectory.md")
def test_cycles_include_each_round_and_preserve_arguments():
    run = TrajectoryAnalysisRunner(detectors=[ToolCallLoopDetector()]).run(
        TrajectoryDataset(
            "loops", "1", (trajectory(*(batch(p) for p in "abababxyyy")),)
        ),
        run_id="run",
    )
    result = run.detections[0].results[0]
    assert result.status == "analyzed"
    assert [(f.code, f.step_ids) for f in result.findings] == [
        ("tool_call_loop", ("1", "2", "3", "4", "5", "6")),
        ("tool_call_loop", ("8", "9", "10")),
    ]
    assert [
        m.value for m in run.metrics if m.name == "finding" and m.aggregation == "count"
    ] == [2]
    assert not run.evaluations


@pytest.mark.parametrize("width", range(3, 9))
def test_two_complete_cycles_match_up_to_eight_steps(width):
    cycle = "abcdefgh"[:width]
    path = trajectory(*(batch(name) for name in cycle * 2))
    [finding] = ToolCallLoopDetector().detect(path).findings
    assert finding.step_ids == tuple(str(i) for i in range(1, 2 * width + 1))


def test_partial_cycle_is_excluded_from_evidence():
    path = trajectory(*(batch(name) for name in "abcabcab"))
    [finding] = ToolCallLoopDetector().detect(path).findings
    assert finding.step_ids == ("1", "2", "3", "4", "5", "6")


@pytest.mark.parametrize(
    "steps",
    [
        [batch(name) for name in "abcdefghi" * 2],
        [batch("a", "b", "a", "b")],
        [batch("a"), batch("a")],
        [batch("a"), batch("b"), batch("a"), batch("c")],
        *[
            [batch("a"), batch("b"), boundary, batch("a"), batch("b")]
            for boundary in [
                step(step_id=1, source="user", message="Run again"),
                step(step_id=1, source="system", message="New task"),
                step(step_id=1, operation="context.compact"),
                step(step_id=1, original_trajectory_id="parent"),
            ]
        ],
    ],
)
def test_parallel_calls_changes_and_boundaries_do_not_make_a_loop(steps):
    result = ToolCallLoopDetector().detect(trajectory(*steps))
    assert result.status == "analyzed"
    assert result.findings == ()


def test_tool_loop_needs_calls():
    assert ToolCallLoopDetector().detect(trajectory()).status == "not_applicable"


@case("text_repetition", "Report step references without reproducing message contents")
@link("repo://docs/domains/trajectory.md")
def test_repetition_is_scoped_to_one_generated_text_part():
    reasoning_fragment = "verify again."
    repeated = "rerun parser\nrerun parser   rerun parser"
    t = trajectory(
        step(step_id=1, source="user", message=repeated),
        step(step_id=2, message=repeated),
        step(step_id=3, message=[ContentPart(type="text", text="检查文件" * 3)]),
        step(
            step_id=4,
            message=[
                ContentPart(
                    type="reasoning", reasoning={"text": (reasoning_fragment + " ") * 3}
                )
            ],
        ),
        step(step_id=5, message="check once. " * 2),
        step(step_id=6, message="---------------------"),
        step(step_id=7, message=[ContentPart(type="text", text="repeated phrase")] * 3),
    )
    result = TextRepetitionDetector().detect(t)
    assert result.status == "analyzed"
    assert result.findings[0].code == "text_repetition"
    assert result.findings[0].step_ids == ("2", "3", "4")
    assert "rerun parser" not in str(result.to_dict())
    assert reasoning_fragment not in str(result.to_dict())


def test_copied_context_and_tool_results_are_not_generated_output():
    text = "repeated phrase " * 4
    t = trajectory(
        step(step_id=1, source="system", message=text),
        step(step_id=2, original_trajectory_id="parent", message=text),
        step(step_id=3, operation="execute_tool", message=text),
        step(step_id=4, operation="workflow", message=text),
    )
    assert TextRepetitionDetector().detect(t).status == "not_applicable"


@dataclass(frozen=True)
class Audit:
    spec: DetectorSpec

    def detect(self, trajectory, *, measurements=()):
        return DetectionResult(
            self.spec.detector_id,
            "analyzed",
            findings=(
                Finding(
                    "text_repetition", "info", "Inspect this output.", step_ids=("1",)
                ),
                Finding(
                    "recording_gap", "info", "No usage was recorded.", step_ids=("1",)
                ),
            ),
        )


def test_shared_smells_are_independent_of_detector_kind_and_rule_type():
    domain = Smell("missing_case", "A required condition was skipped.")
    spec = DetectorSpec(
        "audit",
        "Audit",
        "Review",
        "cost",
        rule_type="soft",
        smells=(domain, TEXT_REPETITION),
    )
    assert DetectorSpec.from_dict(spec.to_dict()) == spec
    assert domain.kind == "domain"
    t = trajectory(step(step_id=1, message="repeated phrase " * 3))
    row = detect(t, [Audit(spec), TextRepetitionDetector()])
    assert [r.detector_id for r in row.results] == ["audit", "text_repetition"]
    assert [r.findings[0].code for r in row.results] == ["text_repetition"] * 2
    legacy = spec.to_dict()
    del legacy["smells"]
    open_spec = DetectorSpec.from_dict(legacy)
    assert open_spec.smells == ()
    assert detect(t, [Audit(open_spec)]).results[0].status == "analyzed"
    with pytest.raises(ValueError, match="duplicate smell"):
        replace(spec, smells=(domain, domain))


@case(
    "mixed_findings",
    "A detector can report both a known smell and an independent observation",
)
@link("repo://docs/domains/trajectory.md")
def test_smell_descriptions_do_not_restrict_findings():
    spec = DetectorSpec("audit", "Audit", "Review", "cost", smells=(TEXT_REPETITION,))
    t = trajectory(step(step_id=1, message="repeated phrase " * 3))
    plain = replace(spec, smells=())
    assert "smells" not in plain.to_dict()
    run = TrajectoryAnalysisRunner(detectors=(Audit(spec),)).run(
        TrajectoryDataset("sample", "1", (t,)), run_id="audit"
    )
    result = run.detections[0].results[0]
    assert result == detect(t, [Audit(plain)]).results[0]
    assert result.status == "analyzed"
    assert [f.code for f in result.findings] == ["text_repetition", "recording_gap"]
    assert {dict(m.dimensions)["code"] for m in run.metrics if m.name == "finding"} == {
        "text_repetition",
        "recording_gap",
    }


def observed(path, text):
    item = batch(path)
    item.actions[0].output = [ContentPart(type="text", text=text)]
    return item


@case("changed_query_same_result", "Different queries can yield identical evidence")
@link("repo://docs/domains/trajectory.md")
def test_changed_queries_with_the_same_result():
    t = trajectory(
        observed("a", "result one"),
        observed("b", "result one"),
        observed("b", "result one"),
        observed("c", "result two"),
    )
    result = RepeatedToolObservationDetector().detect(t)
    assert result.status == "analyzed"
    assert [f.step_ids for f in result.findings] == [("1", "2", "3")]
    assert result.findings[0].code == "repeated_tool_observation"
    assert "result one" not in str(result.to_dict())


def test_missing_ambiguous_or_unchanged_observations():
    check = RepeatedToolObservationDetector()
    unlinked = batch("a")
    assert (
        check.detect(trajectory(batch("a", "b"), unlinked, observed("a", " "))).status
        == "not_applicable"
    )
    for barrier in [
        unlinked,
        batch("other"),
        step(step_id=1, source="user", message="Next"),
    ]:
        result = check.detect(
            trajectory(
                observed("a", "same"),
                observed("a", "same"),
                barrier,
                observed("b", "same"),
            )
        )
        assert result.status == "analyzed"
        assert not result.findings


def test_conflicting_catalog_entries_cannot_overwrite_evidence():
    spec = DetectorSpec("audit", "Audit", "Review", "cost", smells=(TEXT_REPETITION,))
    other = replace(spec, smells=(TEXT_REPETITION, TOOL_CALL_LOOP))
    runner = TrajectoryAnalysisRunner(detectors=[Audit(spec), Audit(other)])
    with pytest.raises(ValueError, match="conflicting detector specs"):
        runner.run(TrajectoryDataset("t", "1", (trajectory(),)), run_id="audit")
