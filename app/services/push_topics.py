"""Helpers for working with push notification topics."""

from __future__ import annotations

import inspect
import uuid
from datetime import UTC, datetime
from itertools import batched
from typing import TYPE_CHECKING, Any

from sqlalchemy import select
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.orm import attributes as orm_attributes

from app.core.config import Settings
from app.core.config import settings as app_settings
from app.core.notification_contract import (
    CANONICAL_NOTIFICATION_TOPICS as CANONICAL_NOTIFICATION_TOPICS,
)
from app.core.notification_contract import (
    canonicalize_notification_topic,
)
from app.models import PushSubscription, UserPushTopic

# Every element of an ``IN (...)`` list is one bind parameter, and asyncpg rejects a
# statement with more than 32767 of them.
IN_LIST_CHUNK = 10_000

if TYPE_CHECKING:
    from collections.abc import Collection, Iterable, Sequence

    from app.core.protocols import AsyncDatabaseSession as AsyncSession


def get_allowed_topics(settings_obj: Settings | None = None) -> list[str]:
    """Return allowed push topics using the provided settings."""

    current_settings = settings_obj or app_settings
    return list(current_settings.notifications_allowed_push_topics_list)


def sort_topics(
    topics: Iterable[str] | None,
    *,
    allowed_topics: Collection[str] | None = None,
    settings_obj: Settings | None = None,
) -> list[str]:
    """Normalize topics and return them ordered according to the allowed list."""

    normalized = normalize_topics(
        topics,
        allowed_topics=allowed_topics,
        settings_obj=settings_obj,
    )
    allowed_list = (
        list(allowed_topics)
        if allowed_topics is not None
        else get_allowed_topics(settings_obj)
    )
    order = {topic: index for index, topic in enumerate(allowed_list)}
    return sorted(normalized, key=lambda topic: order.get(topic, len(order)))


def _resolve_allowed_topics(
    allowed_topics: Collection[str] | None,
    settings_obj: Settings | None,
) -> frozenset[str]:
    if allowed_topics is not None:
        return frozenset(topic.strip().lower() for topic in allowed_topics if topic)
    current_settings = settings_obj or app_settings
    return current_settings.notifications_allowed_push_topics_set


def normalize_topic(
    value: str | None,
    *,
    allowed_topics: Collection[str] | None = None,
    settings_obj: Settings | None = None,
    strict: bool = False,
) -> str | None:
    """Normalize a single topic value.

    Returns the normalized topic (lowercase) if it is allowed. Unknown topics
    are ignored unless ``strict`` is ``True``.
    """

    if value is None:
        return None
    raw_normalized = str(value).strip().lower()
    if not raw_normalized:
        return None
    allowed = _resolve_allowed_topics(allowed_topics, settings_obj)
    normalized = (
        raw_normalized
        if raw_normalized in allowed
        else canonicalize_notification_topic(raw_normalized)
    )
    if normalized not in allowed:
        if strict:
            raise ValueError(f"Unknown notification topic: {value!r}")
        return None
    return normalized


def normalize_topics(
    raw_topics: Iterable[str] | None,
    *,
    allowed_topics: Collection[str] | None = None,
    settings_obj: Settings | None = None,
    strict: bool = False,
) -> list[str]:
    """Normalize and deduplicate an iterable of topics."""

    result: list[str] = []
    seen: set[str] = set()
    if raw_topics is None:
        return result
    for raw in raw_topics:
        normalized = normalize_topic(
            raw,
            allowed_topics=allowed_topics,
            settings_obj=settings_obj,
            strict=strict,
        )
        if normalized is None or normalized in seen:
            continue
        seen.add(normalized)
        result.append(normalized)
    return result


async def resolve_subscription_topics_for_user(
    db: AsyncSession,
    *,
    user_id: uuid.UUID,
    requested_topics: Iterable[str] | None,
) -> list[str]:
    """Return the topics a subscription owned by ``user_id`` must mirror.

    ADR-041: a non-empty request is an explicit preference update that is
    persisted and mirrored to every subscription of the user.  An omitted or
    empty request binds to the canonical ``UserPushTopic`` record without
    rewriting it; no record yields ``[]`` (the all-topics default).  Opting
    out of every topic is an explicit ``PATCH /push/subscribe/topics`` with
    ``[]``.  Another user's data is never read.
    """

    if requested_topics:
        return await synchronize_user_topics(
            db, user_id=user_id, topics=requested_topics
        )
    record = (
        await db.execute(select(UserPushTopic).where(UserPushTopic.user_id == user_id))
    ).scalar_one_or_none()
    if record is None:
        return []
    return normalize_topics(record.topics)


def subscription_supports_topic(
    subscription: PushSubscription | None,
    topic: str | None,
    *,
    allowed_topics: Collection[str] | None = None,
    settings_obj: Settings | None = None,
) -> bool:
    """Check whether a subscription is interested in the provided topic."""

    normalized_topic = normalize_topic(
        topic,
        allowed_topics=allowed_topics,
        settings_obj=settings_obj,
    )
    if normalized_topic is None:
        return True
    if subscription is None:
        return False

    user = getattr(subscription, "user", None)
    preferences = None
    if user is not None:
        try:
            state = orm_attributes.instance_state(user)
            if "push_topic_preferences" not in state.unloaded:
                preferences = getattr(user, "push_topic_preferences", None)
        except (AttributeError, TypeError):
            # Narrowed — SQLAlchemy state inspection edge cases.
            preferences = getattr(user, "push_topic_preferences", None)
    allowed_by_user = True
    if preferences is not None:
        user_topics = normalize_topics(
            getattr(preferences, "topics", None),
            allowed_topics=allowed_topics,
            settings_obj=settings_obj,
        )
        allowed_by_user = normalized_topic in user_topics

    stored = getattr(subscription, "topics", None)
    normalized_existing = normalize_topics(
        stored,
        allowed_topics=allowed_topics,
        settings_obj=settings_obj,
    )
    if normalized_existing:
        return allowed_by_user and (normalized_topic in normalized_existing)
    return allowed_by_user


async def upsert_user_topics(
    db: AsyncSession,
    *,
    user_id: uuid.UUID,
    topics: Iterable[str] | None,
    allowed_topics: Collection[str] | None = None,
    settings_obj: Settings | None = None,
) -> list[str]:
    """Persist normalized user topic preferences without committing."""

    normalized = normalize_topics(
        topics,
        allowed_topics=allowed_topics,
        settings_obj=settings_obj,
    )
    topics_list = list(normalized)
    now = datetime.now(UTC)
    get_bind = getattr(db, "get_bind", None)
    bind = (
        get_bind()
        if callable(get_bind) and not inspect.iscoroutinefunction(get_bind)
        else None
    )
    dialect_name = getattr(getattr(bind, "dialect", None), "name", None)
    if dialect_name in {"postgresql", "sqlite"}:
        stmt: Any
        if dialect_name == "sqlite":
            from sqlalchemy.dialects.sqlite import insert as sqlite_insert

            stmt = (
                sqlite_insert(UserPushTopic)
                .values(user_id=user_id, topics=topics_list, updated_at=now)
                .on_conflict_do_update(
                    index_elements=["user_id"],
                    set_={"topics": topics_list, "updated_at": now},
                )
            )
        else:
            stmt = (
                pg_insert(UserPushTopic)
                .values(user_id=user_id, topics=topics_list, updated_at=now)
                .on_conflict_do_update(
                    index_elements=["user_id"],
                    set_={"topics": topics_list, "updated_at": now},
                )
            )
        await db.execute(stmt)
        # Keep any ORM-loaded UserPushTopic instance in the session identity map
        # synchronized with the Core ON CONFLICT upsert.
        sync_session = getattr(db, "sync_session", None)
        identity_map = getattr(sync_session, "identity_map", None)
        if identity_map is not None:
            for obj in list(identity_map.values()):
                if isinstance(obj, UserPushTopic) and obj.user_id == user_id:
                    orm_attributes.set_committed_value(obj, "topics", list(topics_list))
                    orm_attributes.set_committed_value(obj, "updated_at", now)
        return topics_list

    existing = (
        await db.execute(select(UserPushTopic).where(UserPushTopic.user_id == user_id))
    ).scalar_one_or_none()
    if existing is None:
        db.add(UserPushTopic(user_id=user_id, topics=topics_list))
    else:
        existing.topics = topics_list
    return topics_list


async def synchronize_user_topics(
    db: AsyncSession,
    *,
    user_id: uuid.UUID,
    topics: Iterable[str] | None,
    allowed_topics: Collection[str] | None = None,
    settings_obj: Settings | None = None,
) -> list[str]:
    """Update user preferences and mirror them to all subscriptions."""

    normalized = await upsert_user_topics(
        db,
        user_id=user_id,
        topics=topics,
        allowed_topics=allowed_topics,
        settings_obj=settings_obj,
    )
    subscriptions = (
        (
            await db.execute(
                select(PushSubscription)
                .where(PushSubscription.user_id == user_id)
                .order_by(PushSubscription.id)
                .with_for_update()
            )
        )
        .scalars()
        .all()
    )
    normalized_copy = list(normalized)
    for subscription in subscriptions:
        subscription.topics = list(normalized_copy)
    return normalized_copy


async def filter_user_ids_by_topic(
    db: AsyncSession,
    *,
    user_ids: Sequence[uuid.UUID],
    topic: str | None,
    allowed_topics: Collection[str] | None = None,
    settings_obj: Settings | None = None,
) -> list[uuid.UUID]:
    """Apply the canonical topic preference to every delivery channel.

    Users without an explicit preference record retain the backwards-compatible
    opt-in default. An explicit empty topic list opts out of all topics.
    """

    normalized_topic = normalize_topic(
        topic,
        allowed_topics=allowed_topics,
        settings_obj=settings_obj,
    )
    ordered_ids = list(dict.fromkeys(user_ids))
    if normalized_topic is None or not ordered_ids:
        return ordered_ids
    preferences: dict[uuid.UUID, list[str]] = {}
    # One bind parameter per id: stay under the driver's per-statement cap.
    for id_chunk in batched(ordered_ids, IN_LIST_CHUNK, strict=False):
        rows = (
            await db.execute(
                select(UserPushTopic.user_id, UserPushTopic.topics).where(
                    UserPushTopic.user_id.in_(id_chunk)
                )
            )
        ).all()
        preferences.update(
            {
                uuid.UUID(str(user_id)): normalize_topics(
                    topics,
                    allowed_topics=allowed_topics,
                    settings_obj=settings_obj,
                )
                for user_id, topics in rows
            }
        )
    return [
        user_id
        for user_id in ordered_ids
        if user_id not in preferences or normalized_topic in preferences[user_id]
    ]
