"""Which language a person reads.

The account keeps it (``users.notification_language``): the first sign-in that
names a language stores it, and a switch on the site changes it through the
profile. An account without one is judged by what its sign-ins recorded: the
site sends the chosen language with every request (``Accept-Language``), signing
in stores it on the session (``active_sessions.accept_language``), and a push
subscription remembers the sign-in that registered the browser. Both lookups
here take a whole batch, so the number of queries does not grow with the number
of people.

``users`` is under row-level security, so a caller without a tenant scope reads
no stored language.
"""

from __future__ import annotations

from itertools import batched
from typing import TYPE_CHECKING, cast

from sqlalchemy import func, select, update
from sqlalchemy.exc import SQLAlchemyError

from app.core.localization import SUPPORTED_LOCALES
from app.core.logging import get_logger
from app.models import ActiveSession, User
from app.services.push_topics import IN_LIST_CHUNK

if TYPE_CHECKING:
    import uuid
    from collections.abc import Iterable, Sequence

    from app.core.protocols import AsyncDatabaseSession
    from app.models import PushSubscription

logger = get_logger(__name__)


async def remember_sign_in_language(
    db: AsyncDatabaseSession, user_id: uuid.UUID, language: str
) -> None:
    """Give an account that has no language the one of this sign-in.

    A stored language stays: only a switch on the site changes it. A database
    failure here leaves the sign-in as it is.
    """
    if language not in SUPPORTED_LOCALES:
        return
    try:
        await db.execute(
            update(User)
            .where(User.id == user_id, User.notification_language.is_(None))
            .values(notification_language=language)
        )
        await db.commit()
    except SQLAlchemyError as exc:
        await db.rollback()
        logger.warning("sign_in_language_not_stored", error_type=type(exc).__name__)


async def _stored_languages(
    db: AsyncDatabaseSession, user_ids: Iterable[uuid.UUID]
) -> dict[uuid.UUID, str]:
    """Return the language each account keeps; accounts without one are left out."""
    languages: dict[uuid.UUID, str] = {}
    for chunk in batched(user_ids, IN_LIST_CHUNK, strict=False):
        rows = await db.execute(
            select(User.id, User.notification_language).where(
                User.id.in_(chunk), User.notification_language.is_not(None)
            )
        )
        # The filter above leaves no NULL language.
        languages.update(cast("Sequence[tuple[uuid.UUID, str]]", rows.tuples().all()))
    return languages


async def _sign_in_languages(
    db: AsyncDatabaseSession, user_ids: Iterable[uuid.UUID]
) -> dict[uuid.UUID, str]:
    """Return the language of each account's newest sign-in that named one.

    Only supported languages count. An account without such a sign-in is left
    out, so that the caller keeps what it would have used anyway.
    """
    languages: dict[uuid.UUID, str] = {}
    for chunk in batched(user_ids, IN_LIST_CHUNK, strict=False):
        newest_first = (
            select(
                ActiveSession.user_id,
                ActiveSession.accept_language,
                func.row_number()
                .over(
                    partition_by=ActiveSession.user_id,
                    order_by=(
                        ActiveSession.created_at.desc(),
                        ActiveSession.id.desc(),
                    ),
                )
                .label("position"),
            )
            .where(
                ActiveSession.user_id.in_(chunk),
                ActiveSession.accept_language.in_(sorted(SUPPORTED_LOCALES)),
            )
            .subquery()
        )
        rows = await db.execute(
            select(newest_first.c.user_id, newest_first.c.accept_language).where(
                newest_first.c.position == 1
            )
        )
        languages.update(rows.tuples().all())
    return languages


async def account_languages(
    db: AsyncDatabaseSession, user_ids: Iterable[uuid.UUID]
) -> dict[uuid.UUID, str]:
    """Return the stored language of each account, else that of its sign-ins."""
    wanted = dict.fromkeys(user_ids)
    languages = await _stored_languages(db, wanted)
    languages.update(
        await _sign_in_languages(db, [item for item in wanted if item not in languages])
    )
    return languages


async def subscription_languages(
    db: AsyncDatabaseSession, subscriptions: Sequence[PushSubscription]
) -> dict[uuid.UUID, str]:
    """Return the language of each browser, keyed by subscription id.

    The owner's stored language decides. Without one, the sign-in that
    registered the browser does, and where that is not stored (an old row, a
    purged session, an unsupported language), the owner's newest sign-in. A
    browser with none of these is left out.
    """
    stored = await _stored_languages(
        db, dict.fromkeys(item.user_id for item in subscriptions)
    )
    languages = {
        item.id: stored[item.user_id]
        for item in subscriptions
        if item.user_id in stored
    }
    others = [item for item in subscriptions if item.id not in languages]
    sign_in_ids = dict.fromkeys(item.session_id for item in others if item.session_id)
    by_sign_in: dict[uuid.UUID, str] = {}
    for chunk in batched(sign_in_ids, IN_LIST_CHUNK, strict=False):
        rows = await db.execute(
            select(ActiveSession.id, ActiveSession.accept_language).where(
                ActiveSession.id.in_(chunk),
                ActiveSession.accept_language.in_(sorted(SUPPORTED_LOCALES)),
            )
        )
        # The filter above leaves no NULL language.
        by_sign_in.update(cast("Sequence[tuple[uuid.UUID, str]]", rows.tuples().all()))

    languages.update(
        {
            item.id: by_sign_in[item.session_id]
            for item in others
            if item.session_id in by_sign_in
        }
    )
    unresolved = [item for item in others if item.id not in languages]
    by_account = await _sign_in_languages(
        db, dict.fromkeys(item.user_id for item in unresolved)
    )
    languages.update(
        {
            item.id: by_account[item.user_id]
            for item in unresolved
            if item.user_id in by_account
        }
    )
    return languages
