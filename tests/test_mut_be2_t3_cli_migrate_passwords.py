"""The PostgreSQL statements of the legacy password inventory."""

from __future__ import annotations

from unittest.mock import AsyncMock, MagicMock

import pytest
from sqlalchemy.dialects import postgresql

from app.cli import migrate_passwords


def _postgres_session(result: MagicMock) -> MagicMock:
    session = MagicMock()
    session.__aenter__ = AsyncMock(return_value=session)
    session.__aexit__ = AsyncMock(return_value=False)
    session.get_bind.return_value.dialect.name = "postgresql"
    session.execute = AsyncMock(return_value=result)
    return session


def _sent_sql(session: MagicMock) -> str:
    statement = session.execute.await_args.args[0]
    return str(
        statement.compile(
            dialect=postgresql.dialect(), compile_kwargs={"literal_binds": True}
        )
    )


@pytest.mark.asyncio
async def test_count_treats_a_missing_bypass_role_as_no_authority(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    result = MagicMock()
    result.one.return_value = (True, 0)
    session = _postgres_session(result)
    monkeypatch.setattr(migrate_passwords, "async_session", lambda: session)

    await migrate_passwords._count_bcrypt_users()

    # to_regrole() is NULL when the role does not exist; NULL must read as false.
    sql = _sent_sql(session)
    assert sql.startswith("SELECT coalesce(pg_catalog.pg_has_role(")
    assert "'MEMBER'), false)" in sql


@pytest.mark.asyncio
async def test_id_sample_is_ordered_after_the_authority_join(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    result = MagicMock()
    result.all.return_value = [(True, None)]
    session = _postgres_session(result)
    monkeypatch.setattr(migrate_passwords, "async_session", lambda: session)

    assert await migrate_passwords._report_bcrypt_users(limit=5, show_ids=True) == []

    # A join does not keep the order of the bounded sample inside it.
    assert _sent_sql(session).rstrip().endswith(".user_id")
    assert " ORDER BY " in _sent_sql(session).rsplit("LEFT OUTER JOIN", 1)[1]
