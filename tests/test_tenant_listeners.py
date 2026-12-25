"""The transaction listener that hands the tenant to PostgreSQL row security."""

from __future__ import annotations

from collections.abc import Iterator
from types import SimpleNamespace
from uuid import uuid4

import pytest
from sqlalchemy import create_engine, event
from sqlalchemy.orm import Session

from app.core.db import listeners
from app.core.db.listeners import register_tenant_listeners, set_pg_tenant_context


@pytest.fixture
def settings_written() -> Iterator[tuple[SimpleNamespace, list[tuple]]]:
    """A connection that runs the listener's statements and records each setting."""
    written: list[tuple] = []
    engine = create_engine("sqlite://")

    @event.listens_for(engine, "connect")
    def _provide_set_config(dbapi_connection, record) -> None:
        dbapi_connection.create_function(
            "set_config", 3, lambda *args: written.append(args)
        )

    with engine.connect() as connection:
        yield (
            SimpleNamespace(
                dialect=SimpleNamespace(name="postgresql"),
                execute=connection.execute,
            ),
            written,
        )
    engine.dispose()


@pytest.mark.parametrize("tenant", [uuid4(), None], ids=["tenant", "no-tenant"])
def test_each_transaction_carries_the_current_tenant_or_none(
    settings_written, monkeypatch, tenant
) -> None:
    connection, written = settings_written
    monkeypatch.setattr(listeners, "get_current_tenant", lambda: tenant)
    monkeypatch.setattr(listeners, "get_bypass_rls", lambda: False)

    set_pg_tenant_context(None, None, connection)

    value = str(tenant) if tenant else ""
    # The third argument keeps the setting inside the transaction.
    assert written == [("app.current_tenant", value, 1)]


@pytest.mark.parametrize(
    ("dialect", "bypass"), [("sqlite", False), ("postgresql", True)]
)
def test_other_databases_and_bypass_sessions_set_nothing(
    settings_written, monkeypatch, dialect, bypass
) -> None:
    connection, written = settings_written
    connection.dialect.name = dialect
    monkeypatch.setattr(listeners, "get_current_tenant", uuid4)
    monkeypatch.setattr(listeners, "get_bypass_rls", lambda: bypass)

    set_pg_tenant_context(None, None, connection)

    assert written == []


def test_registration_subscribes_new_transactions_and_may_be_repeated() -> None:
    was_registered = event.contains(Session, "after_begin", set_pg_tenant_context)
    if was_registered:
        event.remove(Session, "after_begin", set_pg_tenant_context)
    try:
        register_tenant_listeners()
        register_tenant_listeners()

        assert event.contains(Session, "after_begin", set_pg_tenant_context)
        event.remove(Session, "after_begin", set_pg_tenant_context)
        assert not event.contains(Session, "after_begin", set_pg_tenant_context)
    finally:
        if event.contains(Session, "after_begin", set_pg_tenant_context):
            event.remove(Session, "after_begin", set_pg_tenant_context)
        if was_registered:
            event.listen(Session, "after_begin", set_pg_tenant_context)
