"""Behavioural edge checks for EventRepository query limit validation."""

from __future__ import annotations

import uuid
from typing import cast

import pytest
from sqlalchemy.ext.asyncio import AsyncSession

from app.repositories.event_repository import EventRepository


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "limit",
    [
        pytest.param(0, id="zero"),
        pytest.param(-1, id="negative"),
        pytest.param(102, id="above-max"),
        pytest.param(True, id="bool-true"),
        pytest.param(False, id="bool-false"),
        pytest.param("1", id="string"),
    ],
)
async def test_list_user_attended_events_rejects_invalid_limit(
    db_session: AsyncSession,
    limit: object,
) -> None:
    repo = EventRepository(db_session)

    with pytest.raises(
        ValueError,
        match=r"^My-events query limit must be between 1 and 101$",
    ):
        await repo.list_user_attended_events(
            uuid.uuid4(),
            limit=cast(int, limit),
            locale="en",
        )


@pytest.mark.asyncio
@pytest.mark.parametrize("limit", [1, 101])
async def test_list_user_attended_events_accepts_boundary_limits(
    db_session: AsyncSession,
    limit: int,
) -> None:
    repo = EventRepository(db_session)

    rows = await repo.list_user_attended_events(
        uuid.uuid4(),
        limit=limit,
        locale="en",
    )

    assert rows == []
