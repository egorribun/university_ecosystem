"""UUID values must survive the SQLite databases that the tests create.

SQLite picks a column's affinity from its type name. A column declared ``UUID``
is numeric, so a hex value such as ``1234e567`` is stored as a float.
"""

import uuid
from pathlib import Path

import pytest
from sqlalchemy import Uuid, insert, select
from sqlalchemy.ext.asyncio import AsyncSession, create_async_engine

from app.core.database import Base
from app.models import Group, User
from tests.fixtures.database.database import create_sqlite_schema

_NUMBER_LIKE_IDS = {
    "single-e": "12345678-e012-4234-8123-456789012345",
    "digits-only": "12345678-9012-4234-8123-456789012345",
}


@pytest.mark.parametrize("number_like", _NUMBER_LIKE_IDS.values(), ids=_NUMBER_LIKE_IDS)
async def test_number_like_uuid_round_trips(
    db_session: AsyncSession, number_like: str
) -> None:
    group_id = uuid.UUID(number_like)
    user_id = uuid.uuid4()
    await db_session.execute(insert(Group).values(id=group_id, name="affinity"))
    await db_session.execute(
        insert(User).values(
            id=user_id,
            group_id=group_id,
            email="affinity@example.com",
            hashed_password="",
        )
    )

    assert await db_session.scalar(select(Group.id)) == group_id
    assert (
        await db_session.scalar(select(User.group_id).where(User.id == user_id))
        == group_id
    )


async def test_every_uuid_column_of_the_sqlite_schema_is_text(tmp_path: Path) -> None:
    engine = create_async_engine(f"sqlite+aiosqlite:///{tmp_path / 'schema.db'}")
    try:
        await create_sqlite_schema(engine)
        async with engine.connect() as conn:
            declared = {
                (table, row.name): row.type.upper()
                for table in Base.metadata.tables
                for row in await conn.exec_driver_sql(f"PRAGMA table_info({table})")
            }
    finally:
        await engine.dispose()

    uuid_columns = [
        (table.name, column.name)
        for table in Base.metadata.sorted_tables
        for column in table.columns
        if isinstance(column.type, Uuid)
    ]
    assert uuid_columns
    # SQLite gives TEXT affinity to type names with CHAR, CLOB or TEXT, unless
    # they also contain INT.
    not_text = {
        f"{table}.{column}": declared.get((table, column))
        for table, column in uuid_columns
        if not any(
            part in declared.get((table, column), "")
            for part in ("CHAR", "CLOB", "TEXT")
        )
        or "INT" in declared.get((table, column), "")
    }
    assert not_text == {}
