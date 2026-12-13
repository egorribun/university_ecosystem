from __future__ import annotations

from dataclasses import dataclass


@dataclass(slots=True)
class RateLimitInfo:
    """Core rate limit state."""

    allowed: bool
    remaining: int
    retry_after: int


@dataclass(slots=True)
class ProgressiveDelayInfo:
    """Information about progressive delay state."""

    failures: int
    delay_seconds: float
    should_delay: bool


@dataclass(frozen=True, slots=True)
class EndpointRateLimit:
    """Configuration for endpoint-specific rate limits."""

    pattern: str  # Path prefix pattern
    limit: int
    window_seconds: int
    # When set, only paths that also end with it match, and the bucket is separate
    # from the one of the bare prefix.
    suffix: str = ""

    @property
    def bucket(self) -> str:
        """Key that keeps this entry's counter apart from other entries."""
        return f"{self.pattern}*{self.suffix}" if self.suffix else self.pattern
