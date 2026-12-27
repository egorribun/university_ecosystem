import uuid
from datetime import UTC, datetime, time

import rust_ext
from pydantic import BaseModel

from app.core.logging import get_logger

logger = get_logger(__name__)


def _normalize_time_input(value: time) -> datetime:
    """Interpret date-less times without inventing a timezone transition date.

    A time whose utcoffset() is None is naive, even with a tzinfo object, and
    retains the existing UTC convention. Otherwise its explicit offset is
    applied as a fixed offset. The separate weekday remains authoritative;
    inputs requiring a day change need a dated datetime instead.
    """
    offset = value.utcoffset()
    wall_time = datetime.combine(
        datetime(1970, 1, 1).date(), value.replace(tzinfo=None), tzinfo=UTC
    )
    normalized = wall_time if offset is None else wall_time - offset
    if normalized.date() != wall_time.date():
        raise ValueError(
            "Offset-aware time crosses a UTC day; provide a dated datetime "
            "and an explicit schedule weekday"
        )
    return normalized


class ScheduleItemInternal(BaseModel):
    """A recurrence with an explicit weekday, not inferred from its timestamp.

    Dated datetime values retain the persistence normalization contract.
    Date-less times use UTC when semantically naive, or their explicit offset
    when aware; a UTC day rollover is rejected rather than relabeling weekday.
    """

    id: uuid.UUID | int | None = None
    weekday: int | str
    start_time: datetime | time
    end_time: datetime | time
    parity: str
    room: str | None = None
    teacher: str | None = None


class ScheduleOptimizerService:
    """Service to interact with the Rust-based schedule optimizer natively via PyO3."""

    def _to_rust_item(
        self,
        item: ScheduleItemInternal,
        *,
        rust_id_override: int | None = None,
    ) -> rust_ext.ScheduleItem:
        # The Rust ID is an i32 that only maps a result back to its lesson. A
        # UUID has none of its own: the allocator below hands one out per check.
        rust_id = item.id if isinstance(item.id, int) else rust_id_override

        # Date-less times have no DST date or day-rollover policy. Normalize
        # their explicit offset without changing the independent weekday.
        # Leave the existing dated datetime persistence contract unchanged.
        st = item.start_time
        if isinstance(st, time):
            st = _normalize_time_input(st)

        et = item.end_time
        if isinstance(et, time):
            et = _normalize_time_input(et)

        return rust_ext.ScheduleItem(
            weekday=str(item.weekday),
            # Match repository persistence: semantically naive values are UTC;
            # offset-bearing values must retain their instant when normalized.
            start_time=int(
                (
                    st.replace(tzinfo=UTC)
                    if st.utcoffset() is None
                    else st.astimezone(UTC)
                ).timestamp()
            ),
            end_time=int(
                (
                    et.replace(tzinfo=UTC)
                    if et.utcoffset() is None
                    else et.astimezone(UTC)
                ).timestamp()
            ),
            parity=item.parity,
            id=rust_id,
        )

    def _to_rust_items_with_unique_ids(
        self, items: list[ScheduleItemInternal]
    ) -> tuple[list[rust_ext.ScheduleItem], dict[int, ScheduleItemInternal]]:
        """Convert the lessons of one check with a collision-free ID map.

        Rust exposes a signed 32-bit integer identifier while the domain uses
        UUIDs.  Deriving an integer from only the first four UUID bytes is not
        injective (UUIDv7 values generated in one timestamp window commonly
        collide), so conflict reconstruction must allocate surrogate IDs for
        UUID-backed items and retain the reverse map for this invocation.
        """

        used_ids = {item.id for item in items if isinstance(item.id, int)}
        next_surrogate = 2_147_483_647
        rust_id_map: dict[int, ScheduleItemInternal] = {}
        rust_items: list[rust_ext.ScheduleItem] = []

        for item in items:
            if isinstance(item.id, uuid.UUID):
                while next_surrogate in used_ids:
                    next_surrogate = next_surrogate - 1
                rust_id = next_surrogate
                # ``next_surrogate`` only moves down, so an allocated ID is
                # never revisited during this invocation.
                next_surrogate = next_surrogate - 1
                rust_id_map[rust_id] = item
                rust_items.append(self._to_rust_item(item, rust_id_override=rust_id))
            else:
                rust_item = self._to_rust_item(item)
                rust_items.append(rust_item)
                if isinstance(item.id, int):
                    rust_id_map[item.id] = item

        return rust_items, rust_id_map

    def _from_rust_item(
        self,
        item: rust_ext.ScheduleItem,
        original_room: str | None = None,
        original_teacher: str | None = None,
    ) -> ScheduleItemInternal:
        return ScheduleItemInternal(
            id=item.id,
            weekday=item.weekday,
            start_time=datetime.fromtimestamp(item.start_time, tz=UTC),
            end_time=datetime.fromtimestamp(item.end_time, tz=UTC),
            parity=item.parity,
            room=original_room,
            teacher=original_teacher,
        )

    async def detect_conflicts(
        self, target: ScheduleItemInternal, existing: list[ScheduleItemInternal]
    ) -> list[ScheduleItemInternal]:
        """Call the native Rust extension to detect conflicts."""
        try:
            rust_items, rust_id_map = self._to_rust_items_with_unique_ids(
                [target, *existing]
            )
            target_rust = rust_items[0]
            existing_rust = rust_items[1:]

            conflicts_rust = rust_ext.detect_conflicts(target_rust, existing_rust)

            result = []
            for c_item in conflicts_rust:
                orig = (
                    rust_id_map.get(c_item.id) if isinstance(c_item.id, int) else None
                )
                room = orig.room if orig else None
                teacher = orig.teacher if orig else None
                orig_id = orig.id if orig else c_item.id
                reconstructed = self._from_rust_item(c_item, room, teacher)
                reconstructed.id = orig_id
                result.append(reconstructed)

            return result
        # Narrow to Rust/PyO3 error types.
        except (RuntimeError, ImportError, OSError) as e:
            # Re-raise instead of returning empty — an empty list is
            # indistinguishable from "no conflicts", which lets the caller create
            # a conflicting schedule entry.  Callers must handle the exception.
            logger.error("Native PyO3 conflict detection failed: %s", e)
            raise RuntimeError("Schedule conflict detection unavailable") from e
