"""Write event ownership and attendance relationships to SpiceDB.

``schema.zed`` grants ``event`` permissions through the ``creator`` and
``attendee`` relations, but application code previously never wrote them. This
module is the writer for those relations. Both are written best effort on the
backend request path after the domain commit:

- ``creator`` by the event service after ``create_event`` commits.
- ``attendee`` by the attendance service after register/unregister commits.
- ``group`` ``participant`` by the registration/create handlers and profile
  service after a ``group_id`` change commits (see ``sync_group_participant``).
  Group schedules are gated by ``group#view``, which includes ``participant``.

A transient SpiceDB failure is retried a bounded number of times within the
write timeout; the creator grant also gets a bounded number of further full
writes. A failure that remains is logged and never fails the request. The
event and group backfill scripts restore missing grants for current database
rows. They do not remove stale grants left by failed deletes or reordered
concurrent writes. These writes are owned by the backend request path and
do not go through the outbox.

Authentication is carried by the shared channel (see ``app.core.spicedb``), so
no per-call metadata is attached here. Permission checks use SpiceDB's default
consistency, so a relation written just now can take a few seconds to be seen.
The event ``edit`` and ``delete`` checks ask for a fully consistent answer, so
a creator can change or delete an event right after creating it.
"""

from __future__ import annotations

import asyncio
from collections.abc import Sequence
from typing import Final
from uuid import UUID

import grpc.aio
from authzed.api.v1 import (
    ObjectReference,
    Relationship,
    RelationshipUpdate,
    SubjectReference,
    WriteRelationshipsRequest,
)
from authzed.api.v1.permission_service_pb2_grpc import PermissionsServiceStub

from app.core.log_reference import log_reference
from app.core.logging import get_logger
from app.core.spicedb import acquire_shared_spicedb_channel

logger = get_logger(__name__)

EVENT_OBJECT_TYPE: Final = "event"
USER_OBJECT_TYPE: Final = "user"
CREATOR_RELATION: Final = "creator"
ATTENDEE_RELATION: Final = "attendee"
GROUP_OBJECT_TYPE: Final = "group"
GROUP_PARTICIPANT_RELATION: Final = "participant"

# Upper bound on one relationship write, retries included. Attendance writes
# happen on the request path, so the bound stays short.
WRITE_TIMEOUT_SECONDS: Final = 5.0

# A transient SpiceDB failure (a restarting server, a dropped connection) must
# not silently drop a best-effort grant: without ``event#creator`` a teacher
# cannot delete their own event. TOUCH and DELETE are idempotent, so a write is
# retried after these pauses, inside the same overall WRITE_TIMEOUT_SECONDS.
# Permanent errors (permission, validation, precondition) are not retried.
RETRY_DELAYS_SECONDS: Final = (0.2, 0.5)
_TRANSIENT_CODES: Final = frozenset(
    {
        grpc.StatusCode.UNAVAILABLE,
        grpc.StatusCode.DEADLINE_EXCEEDED,
        grpc.StatusCode.RESOURCE_EXHAUSTED,
        grpc.StatusCode.ABORTED,
    }
)

# The creator grant decides whether an author can edit the event they have just
# created, so a creator TOUCH whose own retries ended on a transient failure (or
# on WRITE_TIMEOUT_SECONDS) gets further full attempts after a pause. Worst case
# on the request path: CREATOR_SYNC_ATTEMPTS * WRITE_TIMEOUT_SECONDS plus the
# pauses. The sync stays best effort: a failure that remains is logged only.
CREATOR_SYNC_ATTEMPTS: Final = 2
CREATOR_RETRY_DELAY_SECONDS: Final = 1.0

_OPERATIONS: Final[dict[str, RelationshipUpdate.Operation.ValueType]] = {
    "touch": RelationshipUpdate.OPERATION_TOUCH,
    "delete": RelationshipUpdate.OPERATION_DELETE,
}


class RelationshipWriteError(RuntimeError):
    """A SpiceDB relationship write was not confirmed."""


def build_event_relationship_update(
    *,
    operation: str,
    relation: str,
    event_id: UUID | int,
    user_id: UUID | int,
) -> RelationshipUpdate:
    """Return ``event:{event_id}#{relation}@user:{user_id}`` as an update.

    ``operation`` is ``"touch"`` (idempotent upsert) or ``"delete"``.
    """
    if operation not in _OPERATIONS:
        raise ValueError(f"unsupported relationship operation: {operation!r}")
    if relation not in (CREATOR_RELATION, ATTENDEE_RELATION):
        raise ValueError(f"unsupported event relation: {relation!r}")
    return _relationship_update(
        operation=operation,
        object_type=EVENT_OBJECT_TYPE,
        object_id=event_id,
        relation=relation,
        user_id=user_id,
    )


def build_group_participant_update(
    *,
    operation: str,
    group_id: UUID | int,
    user_id: UUID | int,
) -> RelationshipUpdate:
    """Return ``group:{group_id}#participant@user:{user_id}`` as an update.

    ``operation`` is ``"touch"`` (idempotent upsert) or ``"delete"``.
    """
    return _relationship_update(
        operation=operation,
        object_type=GROUP_OBJECT_TYPE,
        object_id=group_id,
        relation=GROUP_PARTICIPANT_RELATION,
        user_id=user_id,
    )


def _relationship_update(
    *,
    operation: str,
    object_type: str,
    object_id: UUID | int,
    relation: str,
    user_id: UUID | int,
) -> RelationshipUpdate:
    if operation not in _OPERATIONS:
        raise ValueError(f"unsupported relationship operation: {operation!r}")
    return RelationshipUpdate(
        operation=_OPERATIONS[operation],
        relationship=Relationship(
            resource=ObjectReference(object_type=object_type, object_id=str(object_id)),
            relation=relation,
            subject=SubjectReference(
                object=ObjectReference(
                    object_type=USER_OBJECT_TYPE, object_id=str(user_id)
                )
            ),
        ),
    )


class EventRelationshipWriter:
    """Writes event creator/attendee relations through an open async channel."""

    def __init__(self, channel: grpc.aio.Channel) -> None:
        self._channel = channel

    async def touch_creator(self, event_id: UUID | int, user_id: UUID | int) -> None:
        await self.write(
            [_update("touch", CREATOR_RELATION, event_id, user_id)],
        )

    async def delete_creator(self, event_id: UUID | int, user_id: UUID | int) -> None:
        await self.write([_update("delete", CREATOR_RELATION, event_id, user_id)])

    async def touch_attendee(self, event_id: UUID | int, user_id: UUID | int) -> None:
        await self.write([_update("touch", ATTENDEE_RELATION, event_id, user_id)])

    async def delete_attendee(self, event_id: UUID | int, user_id: UUID | int) -> None:
        await self.write([_update("delete", ATTENDEE_RELATION, event_id, user_id)])

    async def touch_group_participant(
        self, group_id: UUID | int, user_id: UUID | int
    ) -> None:
        await self.write(
            [
                build_group_participant_update(
                    operation="touch", group_id=group_id, user_id=user_id
                )
            ]
        )

    async def delete_group_participant(
        self, group_id: UUID | int, user_id: UUID | int
    ) -> None:
        await self.write(
            [
                build_group_participant_update(
                    operation="delete", group_id=group_id, user_id=user_id
                )
            ]
        )

    async def write(self, updates: Sequence[RelationshipUpdate]) -> None:
        """Send one WriteRelationships request; raise on any unconfirmed failure.

        A transient failure is retried after each of ``RETRY_DELAYS_SECONDS``;
        every attempt and pause share the overall ``WRITE_TIMEOUT_SECONDS``.
        """
        if not updates:
            return
        stub = PermissionsServiceStub(self._channel)
        request = WriteRelationshipsRequest(updates=list(updates))
        try:
            async with asyncio.timeout(WRITE_TIMEOUT_SECONDS):
                for delay in RETRY_DELAYS_SECONDS:
                    try:
                        await stub.WriteRelationships(request)
                        return
                    except (grpc.aio.AioRpcError, OSError) as err:
                        if not _is_transient(err):
                            raise
                    await asyncio.sleep(delay)
                # The last attempt: its failure is final.
                await stub.WriteRelationships(request)
        except (grpc.aio.AioRpcError, OSError, TimeoutError) as err:
            raise RelationshipWriteError(
                "SpiceDB relationship write was not confirmed"
            ) from err


def _is_transient(err: grpc.aio.AioRpcError | OSError) -> bool:
    if isinstance(err, grpc.aio.AioRpcError):
        return err.code() in _TRANSIENT_CODES
    return True


def _update(
    operation: str, relation: str, event_id: UUID | int, user_id: UUID | int
) -> RelationshipUpdate:
    return build_event_relationship_update(
        operation=operation,
        relation=relation,
        event_id=event_id,
        user_id=user_id,
    )


def _is_retryable_write_failure(err: RelationshipWriteError) -> bool:
    """True when the write ended on a transient failure or on its time bound."""
    cause = err.__cause__
    # TimeoutError (the exhausted WRITE_TIMEOUT_SECONDS) is an OSError.
    return isinstance(cause, (grpc.aio.AioRpcError, OSError)) and _is_transient(cause)


async def sync_event_creator(event_id: UUID | int, user_id: UUID | int | None) -> None:
    """Best-effort ``event#creator`` TOUCH after the event commit.

    A missing creator is a no-op. A transient failure is retried up to
    ``CREATOR_SYNC_ATTEMPTS`` full writes; a failure that remains is logged and
    swallowed so that the committed event is never reported as failed. The
    backfill script reconciles missed relations.
    """
    if user_id is None:
        return
    relationship_ref = log_reference("event-creator", event_id, user_id)
    writer = EventRelationshipWriter(await acquire_shared_spicedb_channel())
    for attempt in range(1, CREATOR_SYNC_ATTEMPTS):
        try:
            await writer.touch_creator(event_id, user_id)
            return
        except RelationshipWriteError as err:
            if not _is_retryable_write_failure(err):
                _log_creator_sync_failed(relationship_ref, err, attempts=attempt)
                return
            logger.info(
                "event_creator_relationship_sync_retry",
                operation="touch",
                relationship_ref=relationship_ref,
                attempt=attempt,
                error_type=type(err.__cause__).__name__,
            )
        await asyncio.sleep(CREATOR_RETRY_DELAY_SECONDS)
    # The last attempt: its failure is final.
    try:
        await writer.touch_creator(event_id, user_id)
    except RelationshipWriteError as err:
        _log_creator_sync_failed(relationship_ref, err, attempts=CREATOR_SYNC_ATTEMPTS)


def _log_creator_sync_failed(
    relationship_ref: str, err: RelationshipWriteError, *, attempts: int
) -> None:
    logger.warning(
        "event_creator_relationship_sync_failed",
        operation="touch",
        relationship_ref=relationship_ref,
        attempts=attempts,
        error_type=type(err).__name__,
    )


async def sync_event_attendee(
    event_id: UUID | int, user_id: UUID | int, *, attending: bool
) -> None:
    """Best-effort ``event#attendee`` sync after an attendance commit.

    There is no domain event for attendance, so a SpiceDB failure is logged and
    swallowed. The TOUCH-only backfill restores missing grants, not failed
    deletions.
    """
    operation = "touch" if attending else "delete"
    try:
        writer = EventRelationshipWriter(await acquire_shared_spicedb_channel())
        if attending:
            await writer.touch_attendee(event_id, user_id)
        else:
            await writer.delete_attendee(event_id, user_id)
    except RelationshipWriteError as err:
        logger.warning(
            "event_attendee_relationship_sync_failed",
            operation=operation,
            relationship_ref=log_reference("event-attendee", event_id, user_id),
            error_type=type(err).__name__,
        )


async def sync_group_participant(
    user_id: UUID | int,
    old_group_id: UUID | int | None,
    new_group_id: UUID | int | None,
) -> None:
    """Best-effort ``group#participant`` sync after a ``group_id`` change commits.

    The old membership is DELETEd and the new one TOUCHed in one request. An
    unchanged or entirely absent membership is a no-op. A SpiceDB failure is
    logged and swallowed. The TOUCH-only backfill restores missing grants, not failed
    deletions.
    """
    if old_group_id == new_group_id:
        return
    updates: list[RelationshipUpdate] = []
    if old_group_id is not None:
        updates.append(
            build_group_participant_update(
                operation="delete", group_id=old_group_id, user_id=user_id
            )
        )
    if new_group_id is not None:
        updates.append(
            build_group_participant_update(
                operation="touch", group_id=new_group_id, user_id=user_id
            )
        )
    try:
        writer = EventRelationshipWriter(await acquire_shared_spicedb_channel())
        await writer.write(updates)
    except RelationshipWriteError as err:
        logger.warning(
            "group_participant_relationship_sync_failed",
            update_count=len(updates),
            delete_ref=_participant_ref(old_group_id, user_id),
            touch_ref=_participant_ref(new_group_id, user_id),
            error_type=type(err).__name__,
        )


def _participant_ref(group_id: UUID | int | None, user_id: UUID | int) -> str | None:
    """Reference one ``group#participant`` update, or ``None`` when it is absent."""
    if group_id is None:
        return None
    return log_reference("group-participant", group_id, user_id)


__all__ = [
    "ATTENDEE_RELATION",
    "CREATOR_RELATION",
    "GROUP_PARTICIPANT_RELATION",
    "EventRelationshipWriter",
    "RelationshipWriteError",
    "build_event_relationship_update",
    "build_group_participant_update",
    "sync_event_attendee",
    "sync_event_creator",
    "sync_group_participant",
]
