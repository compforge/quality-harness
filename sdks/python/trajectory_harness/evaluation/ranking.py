"""Opt-in score breakdowns. Callers supply domain evidence, weights and job membership."""

from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from math import isfinite
from typing import Literal

from trajectory_harness.observation.detector import Finding


@dataclass(frozen=True, slots=True)
class Score:
    label: str
    value: float | None
    weight: float = 1
    detail: str = ""
    step_ids: tuple[str, ...] = ()
    parts: tuple["Score", ...] = ()

    def __post_init__(self) -> None:
        if not isfinite(self.weight) or self.weight <= 0:
            raise ValueError("score weight must be finite and positive")
        if self.value is not None and not 0 <= self.value <= 100:
            raise ValueError("score must be between 0 and 100")

    @classmethod
    def combine(
        cls,
        label: str,
        parts: tuple["Score", ...],
        *,
        weight: float = 1,
        detail: str = "",
    ) -> "Score":
        # +spec=Unknown evidence remains visible but contributes neither points nor weight. Zero is evidence.
        total = sum(p.weight for p in parts if p.value is not None)
        points = sum(p.weight * p.value for p in parts if p.value is not None)
        return cls(
            label, points / total if total else None, weight, detail, parts=parts
        )

    @classmethod
    def measurement(
        cls,
        label: str,
        value: float | None,
        *,
        best: float,
        worst: float,
        weight: float,
        detail: str = "",
    ) -> "Score":
        """Linearly scale a measurement with explicit direction, clipping outside the anchors."""
        if not isfinite(best) or not isfinite(worst) or best == worst:
            raise ValueError("measurement anchors must be distinct and finite")
        if value is None:
            return cls(label, None, weight, detail)
        if not isfinite(value):
            raise ValueError("measurement must be finite")
        return cls(
            label,
            min(100, max(0, 100 * (value - worst) / (best - worst))),
            weight,
            detail,
        )

    @classmethod
    def penalties(
        cls,
        label: str,
        findings: Sequence[Finding] | None,
        groups: Mapping[str, Mapping[str, float]],
        *,
        weight: float,
    ) -> "Score":
        """Use the strongest hit in each explicit family. None means no observation."""
        seen: set[str] = set()
        deductions = []
        steps = []
        points = 0.0
        for group, costs in groups.items():
            if seen.intersection(costs) or any(
                not isfinite(v) or not 0 <= v <= 100 for v in costs.values()
            ):
                raise ValueError(
                    "penalties require unique codes and values in [0, 100]"
                )
            seen.update(costs)
            hits = [f for f in findings or () if f.code in costs]
            if hits:
                amount = max(costs[f.code] for f in hits)
                points += amount
                codes = ", ".join(sorted({f.code for f in hits}))
                deductions.append(f"{group} −{amount:g} ({codes})")
                steps.extend(step for f in hits for step in f.step_ids)
        value = None if findings is None or not groups else max(0, 100 - points)
        return cls(
            label, value, weight, " · ".join(deductions), tuple(dict.fromkeys(steps))
        )


@dataclass(frozen=True, slots=True)
class RankedTrajectory:
    trajectory_id: str
    scope: str
    title: str
    outcome: Literal["success", "failure", "other"]
    status: str
    score: Score | None = None
    error_code: str = ""
    error_message: str = ""


@dataclass(frozen=True, slots=True)
class RankedJob:
    job_id: str
    title: str
    scope: str
    members: tuple[str, ...]
    score: Score

    @classmethod
    def aggregate(
        cls,
        job_id: str,
        title: str,
        scope: str,
        members: Sequence[tuple[RankedTrajectory, float]],
        *,
        member_weight: float,
        signals: tuple[Score, ...] = (),
    ) -> "RankedJob":
        """Attach each path once and combine the weighted member mean with job-level evidence."""
        parts = tuple(
            Score(
                row.trajectory_id,
                row.score.value if row.score else None,
                weight,
                row.status,
            )
            for row, weight in members
        )
        member_score = Score.combine("Trajectories", parts, weight=member_weight)
        score = Score.combine("Job", (member_score, *signals))
        return cls(job_id, title, scope, tuple(p.label for p in parts), score)


@dataclass(frozen=True, slots=True)
class Ranking:
    policy: str
    description: str
    trajectories: tuple[RankedTrajectory, ...]
    jobs: tuple[RankedJob, ...] = ()

    def __post_init__(self) -> None:
        ids = {t.trajectory_id for t in self.trajectories}
        if len(ids) != len(self.trajectories):
            raise ValueError("duplicate trajectory in ranking")
        if any(
            t.score is not None and t.outcome != "success" for t in self.trajectories
        ):
            raise ValueError("only successful trajectories can be ranked")
        if len({j.job_id for j in self.jobs}) != len(self.jobs):
            raise ValueError("duplicate job in ranking")
        for job in self.jobs:
            members = set(job.members)
            if not members or not members <= ids or len(members) != len(job.members):
                raise ValueError("job needs distinct, known members")
