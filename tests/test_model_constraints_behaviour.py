"""Behavioural tests for maximum-length column CHECK constraints."""

from __future__ import annotations

import pytest
from sqlalchemy import Column, Integer, MetaData, String, Table, insert
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession, create_async_engine

from app.models.constraints import max_length_check


@pytest.mark.asyncio
async def test_max_length_check_names_constraint_and_enforces_limit_in_database() -> (
    None
):
    metadata = MetaData()
    constraint = max_length_check("profiles", "bio", 5)
    assert constraint.name == "ck_profiles_bio_max_length"

    profiles = Table(
        "profiles",
        metadata,
        Column("id", Integer, primary_key=True),
        Column("bio", String(), nullable=True),
        constraint,
    )
    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    try:
        async with engine.begin() as conn:
            await conn.run_sync(metadata.create_all)

        async with AsyncSession(engine) as session:
            await session.execute(insert(profiles).values(id=1, bio=None))
            await session.execute(insert(profiles).values(id=2, bio="abcde"))
            await session.commit()

            with pytest.raises(IntegrityError):
                async with session.begin_nested():
                    await session.execute(insert(profiles).values(id=3, bio="abcdef"))
    finally:
        await engine.dispose()
