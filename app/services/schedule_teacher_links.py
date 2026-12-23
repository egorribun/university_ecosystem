"""The link from a lesson to the account of the person who teaches it.

The link lets a teacher find their own lessons and grants nothing else. Only an
active teacher of the same tenant can be linked, and a link is read only while
its account is one.
"""

from __future__ import annotations

import uuid
from typing import Any

from sqlalchemy import func, select, update

from app import models
from app.core.protocols import AsyncDatabaseSession
from app.models.enums import UserRole
from app.services.schedule_snapshot import record_link_changes

# One university's teachers, and the names its lessons carry.
_MAX_ACCOUNTS = 1000
_MAX_NAMES = 500
_MAX_OWN_LESSONS = 500


class InvalidTeacherAccountError(Exception):
    """Raised when a lesson would be linked to an account that cannot teach it."""


def _teacher_accounts(tenant_id: uuid.UUID | None) -> tuple[Any, ...]:
    return (
        models.User.role == UserRole.TEACHER,
        models.User.is_active.is_(True),
        models.User.tenant_id == tenant_id,
    )


async def require_teacher_account(
    session: AsyncDatabaseSession,
    teacher_id: uuid.UUID,
    *,
    tenant_id: uuid.UUID | None,
) -> None:
    """Refuse anything but an active teacher of the tenant.

    The row stays share-locked until the commit, so an account deletion running
    at the same time cannot leave a link behind.
    """
    found = await session.execute(
        select(models.User.id)
        .where(models.User.id == teacher_id, *_teacher_accounts(tenant_id))
        .with_for_update(read=True)
    )
    if found.scalar_one_or_none() is None:
        raise InvalidTeacherAccountError


async def list_teacher_accounts(
    session: AsyncDatabaseSession,
    *,
    tenant_id: uuid.UUID | None,
    only: uuid.UUID | None = None,
) -> list[tuple[uuid.UUID, str, str]]:
    """``(id, full name, email)`` of the accounts a lesson may be linked to."""
    name = func.coalesce(models.UserProfile.full_name, "")
    statement = (
        select(models.User.id, name, models.User.email)
        .outerjoin(models.UserProfile, models.UserProfile.user_id == models.User.id)
        .where(*_teacher_accounts(tenant_id))
        .order_by(name, models.User.email)
        .limit(_MAX_ACCOUNTS)
    )
    if only is not None:
        statement = statement.where(models.User.id == only)
    return [tuple(row) for row in (await session.execute(statement)).all()]


async def list_unlinked_teachers(
    session: AsyncDatabaseSession,
) -> list[tuple[str, int, list[str]]]:
    """``(name, lessons, group names)`` for the lessons that have no account."""
    lesson = models.Schedule
    rows = (
        await session.execute(
            select(lesson.teacher, models.Group.name, func.count(lesson.id))
            .join(models.Group, models.Group.id == lesson.group_id)
            .where(lesson.teacher_id.is_(None), lesson.teacher != "")
            .group_by(lesson.teacher, models.Group.id, models.Group.name)
            .order_by(lesson.teacher, models.Group.name)
        )
    ).all()
    names: dict[str, tuple[int, list[str]]] = {}
    for teacher, group_name, count in rows:
        lessons, groups = names.get(teacher, (0, []))
        names[teacher] = (lessons + count, [*groups, group_name or ""])
    return [(teacher, *found) for teacher, found in names.items()][:_MAX_NAMES]


async def link_teacher_name(
    session: AsyncDatabaseSession,
    teacher: str,
    teacher_id: uuid.UUID,
    *,
    tenant_id: uuid.UUID | None,
    actor_id: uuid.UUID | None = None,
) -> int:
    """Link every unlinked lesson carrying exactly ``teacher``; return how many.

    Each linked lesson gets the event a single edit records. The caller commits.
    """
    await require_teacher_account(session, teacher_id, tenant_id=tenant_id)
    result = await session.execute(
        update(models.Schedule)
        .where(
            models.Schedule.teacher == teacher,
            models.Schedule.teacher_id.is_(None),
        )
        .values(teacher_id=teacher_id)
        .returning(*models.Schedule.__table__.columns)
    )
    lessons = result.all()
    await record_link_changes(
        session, lessons, previous_teacher_id=None, actor_id=actor_id
    )
    return len(lessons)


async def list_own_lessons(
    session: AsyncDatabaseSession, user: models.User
) -> list[tuple[models.Schedule, str]]:
    """The lessons linked to ``user``, with their group names.

    Empty unless the account is still a teacher: a link outlives a role change.
    """
    if user.role != UserRole.TEACHER:
        return []
    rows = await session.execute(
        select(models.Schedule, models.Group.name)
        .join(models.Group, models.Group.id == models.Schedule.group_id)
        .where(models.Schedule.teacher_id == user.id)
        .order_by(models.Schedule.weekday, models.Schedule.start_time)
        .limit(_MAX_OWN_LESSONS)
    )
    return [(lesson, name or "") for lesson, name in rows.all()]
