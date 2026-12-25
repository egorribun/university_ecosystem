from __future__ import annotations

from types import TracebackType
from unittest.mock import AsyncMock, MagicMock

import pytest
from sqlalchemy.exc import SQLAlchemyError

from app.cli import migrate_passwords
from app.cli.migrate_passwords import (
    InventoryAccessError,
    _count_bcrypt_users,
    _is_postgresql,
    _report_bcrypt_users,
)

_DENIED_MESSAGE = "Legacy inventory authority could not be verified."


class _SessionContext:
    def __init__(self, session: MagicMock) -> None:
        self._session = session

    async def __aenter__(self) -> MagicMock:
        return self._session

    async def __aexit__(
        self,
        exc_type: type[BaseException] | None,
        exc: BaseException | None,
        tb: TracebackType | None,
    ) -> bool:
        return False


def _postgres_session(
    *,
    execute: AsyncMock | None = None,
    get_bind_error: Exception | None = None,
) -> MagicMock:
    session = MagicMock()
    if get_bind_error is not None:
        session.get_bind = MagicMock(side_effect=get_bind_error)
    else:
        bind = MagicMock()
        bind.dialect.name = "postgresql"
        session.get_bind = MagicMock(return_value=bind)
    session.execute = execute or AsyncMock()
    return session


def test_is_postgresql_raises_exact_denied_message_on_bind_error() -> None:
    session = _postgres_session(get_bind_error=SQLAlchemyError("bind failure"))

    with pytest.raises(InventoryAccessError) as caught:
        _is_postgresql(session)

    assert str(caught.value) == _DENIED_MESSAGE


@pytest.mark.asyncio
async def test_count_bcrypt_users_raises_exact_denied_message_on_pg_failures(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    failing_session = _postgres_session(
        execute=AsyncMock(side_effect=SQLAlchemyError("query failure"))
    )
    monkeypatch.setattr(
        migrate_passwords,
        "async_session",
        lambda: _SessionContext(failing_session),
    )

    with pytest.raises(InventoryAccessError) as query_error:
        await _count_bcrypt_users()
    assert str(query_error.value) == _DENIED_MESSAGE
    assert migrate_passwords.bypass_rls_ctx.get() is False

    denied_result = MagicMock()
    denied_result.one.return_value = (False, 0)
    denied_session = _postgres_session(execute=AsyncMock(return_value=denied_result))
    monkeypatch.setattr(
        migrate_passwords,
        "async_session",
        lambda: _SessionContext(denied_session),
    )

    with pytest.raises(InventoryAccessError) as auth_error:
        await _count_bcrypt_users()
    assert str(auth_error.value) == _DENIED_MESSAGE
    assert migrate_passwords.bypass_rls_ctx.get() is False


@pytest.mark.asyncio
async def test_report_bcrypt_users_reports_denied_authority_and_query_failure(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    failing_session = _postgres_session(
        execute=AsyncMock(side_effect=SQLAlchemyError("sample failure"))
    )
    monkeypatch.setattr(
        migrate_passwords,
        "async_session",
        lambda: _SessionContext(failing_session),
    )
    with pytest.raises(InventoryAccessError) as query_error:
        await _report_bcrypt_users(limit=5, show_ids=True)
    assert str(query_error.value) == _DENIED_MESSAGE
    assert migrate_passwords.bypass_rls_ctx.get() is False

    denied_result = MagicMock()
    denied_result.all.return_value = [(False, None)]
    denied_session = _postgres_session(execute=AsyncMock(return_value=denied_result))
    monkeypatch.setattr(
        migrate_passwords,
        "async_session",
        lambda: _SessionContext(denied_session),
    )
    with pytest.raises(InventoryAccessError) as auth_error:
        await _report_bcrypt_users(limit=5, show_ids=True)
    assert str(auth_error.value) == _DENIED_MESSAGE
    assert migrate_passwords.bypass_rls_ctx.get() is False


@pytest.mark.asyncio
async def test_report_bcrypt_users_lists_the_sampled_ids_of_an_authorized_role(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    result = MagicMock()
    result.all.return_value = [(True, "first"), (True, "second"), (True, None)]
    session = _postgres_session(execute=AsyncMock(return_value=result))
    monkeypatch.setattr(
        migrate_passwords, "async_session", lambda: _SessionContext(session)
    )

    sample = await _report_bcrypt_users(limit=5, show_ids=True)

    assert sample == [{"id": "first"}, {"id": "second"}]
