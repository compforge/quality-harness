"""Verify tool execution success across a trajectory."""

from __future__ import annotations

from dataclasses import dataclass

from trajectory_harness.atif import Trajectory

from trajectory_harness._tool_calls import executions
from trajectory_harness.model import (
    step_id,
)
from trajectory_harness.measure import Measurements
from trajectory_harness.verify import VerificationResult, VerifierSpec


@dataclass(frozen=True, slots=True)
class ToolSuccessVerifier:
    spec: VerifierSpec = VerifierSpec(
        verifier_id="tool_success",
        title="Tool success",
        description="Check whether tool executions in the trajectory succeeded.",
        category="effect",
        kind="common",
        owner="trajectory_harness",
    )

    def verify(
        self,
        trajectory: Trajectory,
        *,
        measurements: Measurements = (),
        reference: Trajectory | None = None,
    ) -> VerificationResult:
        del measurements, reference
        calls = list(executions(trajectory.steps))
        if not calls:
            return VerificationResult(
                verifier_id=self.spec.verifier_id,
                status="not_applicable",
                explanation="Trajectory contains no executed tool calls.",
            )

        failed = [call.step for call in calls if call.failed]
        success_rate = round((len(calls) - len(failed)) / len(calls), 3)
        return VerificationResult(
            verifier_id=self.spec.verifier_id,
            status="verified",
            verdict="pass" if not failed else "fail",
            score=success_rate,
            explanation=(
                f"{len(calls) - len(failed)} of {len(calls)} tool calls succeeded."
            ),
            step_ids=tuple(step_id(step) for step in failed),
        )
