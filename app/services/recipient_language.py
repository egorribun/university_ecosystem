"""Which language a person reads, from what their sign-ins already recorded.

No setting names it. The site sends the chosen language with every request
(``Accept-Language``), signing in stores it on the session
(``active_sessions.accept_language``), and a push subscription remembers the
sign-in that registered the browser. Both lookups here take a whole batch, so
the number of queries does not grow with the number of people.
"""

from __future__ import annotations

from itertools import batched
from typing import TYPE_CHECKING, cast

from sqlalchemy import func, select

from app.core.localization import SUPPORTED_LOCALES
from app.models import ActiveSession
from app.services.push_topics import IN_LIST_CHUNK

if TYPE_CHECKING:
    import uuid
    from collections.abc import Iterable, Sequence

    from app.core.protocols import AsyncDatabaseSession
    from app.models import PushSubscription


async def account_languages(
    db: AsyncDatabaseSession, user_ids: Iterable[uuid.UUID]
) -> dict[uuid.UUID, str]:
    """Return the language of each account's newest sign-in that named one.

    Only supported languages count. An account without such a sign-in is left
    out, so that the caller keeps what it would have used anyway.
    """
    languages: dict[uuid.UUID, str] = {}
    for chunk in batched(dict.fromkeys(user_ids), IN_LIST_CHUNK, strict=False):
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


async def subscription_languages(
    db: AsyncDatabaseSession, subscriptions: Sequence[PushSubscription]
) -> dict[uuid.UUID, str]:
    """Return the language of each browser, keyed by subscription id.

    The sign-in that registered the browser decides. Where it is not stored (an
    old row, a purged session, an unsupported language), the owner's newest
    sign-in does. A browser with neither is left out.
    """
    sign_in_ids = dict.fromkeys(
        item.session_id for item in subscriptions if item.session_id
    )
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

    languages = {
        item.id: by_sign_in[item.session_id]
        for item in subscriptions
        if item.session_id in by_sign_in
    }
    unresolved = [item for item in subscriptions if item.id not in languages]
    by_account = await account_languages(db, [item.user_id for item in unresolved])
    languages.update(
        {
            item.id: by_account[item.user_id]
            for item in unresolved
            if item.user_id in by_account
        }
    )
    return languages
