"""Built-in common trajectory detectors."""

from trajectory_harness.observation.detectors.cache_retention_bloat import (
    CacheRetentionBloatDetector as CacheRetentionBloatDetector,
)
from trajectory_harness.observation.detectors.context_bloat import (
    ContextBloatWithoutCompactDetector as ContextBloatWithoutCompactDetector,
)
from trajectory_harness.observation.detectors.oversized_tool_observation import (
    OversizedToolObservationDetector as OversizedToolObservationDetector,
)
from trajectory_harness.observation.detectors.post_compact_refetch import (
    PostCompactRefetchDetector as PostCompactRefetchDetector,
)
from trajectory_harness.observation.detectors.repeated_tool_call import (
    RepeatedToolCallDetector as RepeatedToolCallDetector,
)
from trajectory_harness.observation.detectors.repeated_tool_observation import (
    RepeatedToolObservationDetector as RepeatedToolObservationDetector,
)
from trajectory_harness.observation.detectors.retry_loop import (
    RetryLoopDetector as RetryLoopDetector,
)
from trajectory_harness.observation.detectors.short_decision_churn import (
    ShortDecisionChurnDetector as ShortDecisionChurnDetector,
)
from trajectory_harness.observation.detectors.text_repetition import (
    TextRepetitionDetector as TextRepetitionDetector,
)
from trajectory_harness.observation.detectors.tool_call_loop import (
    ToolCallLoopDetector as ToolCallLoopDetector,
)
from trajectory_harness.observation.detectors.unchanged_tool_retry import (
    UnchangedToolRetryDetector as UnchangedToolRetryDetector,
)
