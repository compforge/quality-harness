"""Reusable descriptions of observable behavior, independent of detection rules."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Literal


@dataclass(frozen=True, slots=True)
class Smell:
    """Optional context for a known finding code, including legitimate counterexamples."""

    code: str
    description: str
    counterexamples: tuple[str, ...] = ()
    kind: Literal["common", "domain"] = "domain"

    def __post_init__(self) -> None:
        if not self.code.strip() or not self.description.strip():
            raise ValueError("smell code and description are required")
        if self.kind not in ("common", "domain"):
            raise ValueError("smell kind must be 'common' or 'domain'")

    def to_dict(self) -> dict[str, Any]:
        return {
            "code": self.code,
            "description": self.description,
            "counterexamples": list(self.counterexamples),
            "kind": self.kind,
        }

    @classmethod
    def from_dict(cls, value: dict[str, Any]) -> Smell:
        return cls(
            code=value["code"],
            description=value["description"],
            counterexamples=tuple(value.get("counterexamples", ())),
            kind=value.get("kind", "domain"),
        )


REPEATED_TOOL_OBSERVATION = Smell(
    "repeated_tool_observation",
    "Varying a tool's arguments produces the same observation.",
    ("Two searches with no matches can rule out different hypotheses.",),
    kind="common",
)
REPEATED_TOOL_CALL = Smell(
    "repeated_tool_call",
    "An earlier tool invocation recurs with the same arguments.",
    ("Running the same check after a change can verify the fix.",),
    kind="common",
)
RETRY_LOOP = Smell(
    "retry_loop",
    "A failed action prompts further attempts, including eventual recovery.",
    ("A bounded retry can recover from a transient outage.",),
    kind="common",
)
UNCHANGED_TOOL_RETRY = Smell(
    "unchanged_tool_retry",
    "A failed tool call is retried without changing its arguments.",
    ("A required dependency may have become available.",),
    kind="common",
)
POST_COMPACT_REFETCH = Smell(
    "post_compact_refetch",
    "The agent retrieves the same evidence again after compaction.",
    ("The underlying source may require a freshness check.",),
    kind="common",
)
OVERSIZED_TOOL_OBSERVATION = Smell(
    "oversized_tool_observation",
    "A single tool result contributes a large observation.",
    ("A completeness check may require the full result.",),
    kind="common",
)
SHORT_DECISION_CHURN = Smell(
    "short_decision_churn",
    "Many model calls produce only short decisions.",
    ("Each decision may depend on the preceding tool result.",),
    kind="common",
)
CONTEXT_BLOAT_WITHOUT_COMPACT = Smell(
    "context_bloat_without_compact",
    "A large context keeps growing without observed compaction.",
    ("Later decisions may require all of the accumulated evidence.",),
    kind="common",
)
CACHE_RETENTION_BLOAT = Smell(
    "cache_retention_bloat",
    "A high cache hit rate accompanies substantial context growth.",
    ("A stable cached prefix may still be relevant to every call.",),
    kind="common",
)
TEXT_REPETITION = Smell(
    "text_repetition",
    "A fragment repeats consecutively in recorded agent text.",
    ("Quoted source or a structured output format may require repetition.",),
    kind="common",
)
TOOL_CALL_LOOP = Smell(
    "tool_call_loop",
    "A sequence of tool calls recurs in consecutive rounds.",
    ("A bounded polling protocol may require repeated checks.",),
    kind="common",
)
