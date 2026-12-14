"""Internal predicates over ATIF trajectory steps."""

from trajectory_harness.observation.atif import Step
from trajectory_harness.observation.model import step_name, step_operation


def is_compact_step(step: Step) -> bool:
    if step.compaction is not None:
        return True
    operation = step_operation(step).lower().replace("_", ".")
    name = step_name(step).lower().replace("_", ".")
    return operation in {"compact", "context.compact"} or name in {
        "compact",
        "context.compact",
    }
