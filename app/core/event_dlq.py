"""
Dead Letter Queue for failed domain events.

Provides storage and replay capabilities for events that failed processing.
"""

from __future__ import annotations

import asyncio
import random
from collections import deque
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import TYPE_CHECKING, Any

from app.core.database_error_privacy import safe_error_text
from app.core.logging import get_logger

if TYPE_CHECKING:
    from app.core.events import DomainEvent, EventBus
    from app.core.ratelimit.circuit_breaker import RedisCircuitBreaker

logger = get_logger(__name__)


@dataclass
class FailedEvent:
    """
    Record of a failed event for the DLQ.

    Contains the original event, error details, and metadata about the failure.
    """

    event: DomainEvent
    error: str
    error_type: str
    failed_at: datetime = field(default_factory=lambda: datetime.now(UTC))
    handler_name: str | None = None
    retry_count: int = 0

    def to_dict(self) -> dict[str, Any]:
        """Convert to dictionary for serialization."""
        return {
            "event_id": self.event.event_id,
            "event_type": self.event.event_type,
            "error": self.error,
            "error_type": self.error_type,
            "failed_at": self.failed_at.isoformat(),
            "handler_name": self.handler_name,
            "retry_count": self.retry_count,
        }


class DeadLetterQueue:
    """
    In-memory Dead Letter Queue for failed events.

    Provides:
    - Storage for failed events with configurable max size
    - Thread-safe async operations
    - Automated recovery replay engine with thundering herd prevention,
      rate limiting, and exponential backoff.
    """

    def __init__(
        self,
        max_size: int = 1000,
        *,
        event_bus: EventBus | None = None,
        circuit_breaker: RedisCircuitBreaker | None = None,
    ) -> None:
        """
        Initialize the DLQ.

        Args:
            max_size: Maximum number of events to store. Oldest events
                      are dropped when limit is reached.
            event_bus: Optional EventBus instance for replay.
            circuit_breaker: Optional RedisCircuitBreaker; ``auto_replay`` pauses
                             while it is open.
        """
        logger.warning(
            "DeadLetterQueue is using in-memory storage — all events will be "
            "lost on process restart. Consider a persistent backend for "
            "production use.",
        )
        self._queue: deque[FailedEvent] = deque(maxlen=max_size)
        self._lock = asyncio.Lock()
        self._replay_lock = asyncio.Lock()
        self._max_size = max_size
        self._event_bus = event_bus
        self._circuit_breaker: RedisCircuitBreaker | None = circuit_breaker
        self._is_replaying = False
        self._last_replay_at: datetime | None = None
        self._total_replayed_success = 0
        self._total_replayed_failed = 0

    @property
    def size(self) -> int:
        """Return current number of events in the queue."""
        return len(self._queue)

    @property
    def max_size(self) -> int:
        """Return maximum queue size."""
        return self._max_size

    @property
    def is_replaying(self) -> bool:
        """Return whether automated replay is currently executing."""
        return self._is_replaying

    async def auto_replay(
        self,
        bus: EventBus | None = None,
        *,
        batch_size: int = 20,
        max_retries: int = 3,
        base_backoff: float = 0.1,
        max_backoff: float = 5.0,
        jitter: float = 0.1,
        rate_limit_delay: float = 0.01,
        force: bool = False,
    ) -> tuple[int, int]:
        """
        Automated recovery replay engine.

        Strict dispatch awaits handler outcomes without recursively enqueueing
        failures. It does not create a database transaction or durable storage.
        Successful siblings may run again after partial failure; handlers must
        be idempotent. Existing terminal policy drops events at max_retries.
        In-memory records are also lost on process restart or capacity eviction.

        Features:
        - Thundering herd prevention via asyncio lock
        - Rate-limited batch processing
        - Exponential backoff with jitter on failures
        - Circuit breaker monitoring during replay

        Returns:
            Tuple of (successful_count, failed_count)
        """
        target_bus = bus or self._event_bus
        if not target_bus:
            logger.warning("Auto-replay requested but no EventBus is attached")
            return (0, 0)

        # Thundering herd prevention: if replay is already in progress, skip or return
        if self._replay_lock.locked() and not force:
            logger.info(
                "Auto-replay already in progress; skipping trigger (thundering herd prevention)"
            )
            return (0, 0)

        async with self._replay_lock:
            self._is_replaying = True
            self._last_replay_at = datetime.now(UTC)
            total_success = 0
            total_failed = 0

            try:
                while len(self._queue) > 0:
                    if self._circuit_breaker and not force:
                        if (
                            getattr(
                                self._circuit_breaker.state,
                                "name",
                                str(self._circuit_breaker.state),
                            )
                            == "OPEN"
                        ):
                            logger.warning(
                                "Circuit breaker is OPEN during auto-replay; pausing replay engine"
                            )
                            break

                    async with self._lock:
                        batch = list(self._queue)[:batch_size]

                    if not batch:
                        break

                    batch_success = 0
                    batch_failed = 0
                    circuit_paused = False

                    for failed in batch:
                        admission = None
                        if self._circuit_breaker:
                            admission = self._circuit_breaker.admit_request(force=force)
                            if not admission.allowed and not force:
                                circuit_paused = True
                                break

                        try:
                            await target_bus.publish(failed.event, durable=True)
                            await self.remove(failed.event.event_id)
                            batch_success += 1
                            self._total_replayed_success += 1
                            if self._circuit_breaker:
                                self._circuit_breaker.record_success(admission)
                        except Exception as exc:  # RZ-22-01-JUSTIFIED: Replay handler error must be captured for exponential backoff update
                            batch_failed += 1
                            self._total_replayed_failed += 1
                            failed.retry_count += 1

                            backoff = min(
                                base_backoff * (2**failed.retry_count)
                                + random.uniform(0, jitter),  # noqa: S311 # nosec B311
                                max_backoff,
                            )
                            if failed.retry_count >= max_retries:
                                await self.remove(failed.event.event_id)
                                logger.error(
                                    "Event permanently failed DLQ replay",
                                    event_type=failed.event.event_type,
                                    retry_count=failed.retry_count,
                                    error_type=type(exc).__name__,
                                )

                            if self._circuit_breaker:
                                self._circuit_breaker.record_failure(admission)

                            if backoff > 0:
                                await asyncio.sleep(backoff)
                        finally:
                            if self._circuit_breaker and admission is not None:
                                self._circuit_breaker.abandon_request(admission)

                        if rate_limit_delay > 0:
                            await asyncio.sleep(rate_limit_delay)

                    total_success += batch_success
                    total_failed += batch_failed

                    if circuit_paused:
                        # The queue is unchanged when the breaker rejects a
                        # request; leave the outer loop or it will spin forever.
                        break

                    if batch_failed > 0 and not force:
                        # Pause replay run on batch failure to allow backoff
                        break
            finally:
                self._is_replaying = False

            return (total_success, total_failed)

    async def get_replay_status(self) -> dict[str, Any]:
        """Get metrics on replay status, queue depth, and auto-replay configurations."""
        async with self._lock:
            return {
                "size": len(self._queue),
                "max_size": self._max_size,
                "is_replaying": self._is_replaying,
                "auto_replay_enabled": self._circuit_breaker is not None,
                "last_replay_at": (
                    self._last_replay_at.isoformat() if self._last_replay_at else None
                ),
                "total_replayed_success": self._total_replayed_success,
                "total_replayed_failed": self._total_replayed_failed,
            }

    async def add(
        self,
        event: DomainEvent,
        error: Exception,
        handler_name: str | None = None,
    ) -> None:
        """
        Add a failed event to the queue.

        Args:
            event: The domain event that failed.
            error: The exception that caused the failure.
            handler_name: Optional name of the handler that failed.
        """
        retry_count = 0
        if hasattr(event, "metadata") and hasattr(event.metadata, "retry_count"):
            retry_count = event.metadata.retry_count

        failed = FailedEvent(
            event=event,
            error=safe_error_text(error),
            error_type=type(error).__name__,
            handler_name=handler_name,
            retry_count=retry_count,
        )

        async with self._lock:
            self._queue.append(failed)
            logger.warning(
                "Event added to DLQ",
                event_type=event.event_type,
                error_type=failed.error_type,
            )

    async def remove(self, event_id: str) -> bool:
        """
        Remove a specific event from the queue.

        Args:
            event_id: The ID of the event to remove.

        Returns:
            True if event was found and removed, False otherwise.
        """
        async with self._lock:
            for i, failed in enumerate(self._queue):
                if failed.event.event_id == event_id:
                    del self._queue[i]
                    logger.info(
                        "Event removed from DLQ", event_type=failed.event.event_type
                    )
                    return True
            return False


# Global DLQ instance
dead_letter_queue = DeadLetterQueue()


__all__ = [
    "DeadLetterQueue",
    "FailedEvent",
    "dead_letter_queue",
]
