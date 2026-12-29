"""Behavioral mutation tests for database error privacy helpers."""

from __future__ import annotations

import asyncpg
import pytest
from sqlalchemy.exc import IntegrityError

from app.core import database_error_privacy as privacy

_VALUE = "ivanov"
_DETAIL = f"DETAIL:  Key (login)=({_VALUE}) already exists."
_UNIQUE = 'duplicate key value violates unique constraint "uq_users_login"'
_FIELDS = "UniqueViolationError: SQLSTATE 23505, constraint uq_users_login, table users"


def _violation() -> IntegrityError:
    driver = asyncpg.exceptions.UniqueViolationError(f"{_UNIQUE} {_DETAIL}")
    driver.__dict__.update(constraint_name="uq_users_login", table_name="users")
    return IntegrityError("INSERT", {}, driver)


class _GuardedError(Exception):
    _armed = False

    def __getattribute__(self, name: str) -> object:
        if name in {"__cause__", "__context__"} and object.__getattribute__(
            self, "_armed"
        ):
            raise RuntimeError("hook ran")
        return object.__getattribute__(self, name)


class _GuardedGroup(BaseExceptionGroup[BaseException]):
    _armed = False

    def __getattribute__(self, name: str) -> object:
        if name == "exceptions" and object.__getattribute__(self, "_armed"):
            raise RuntimeError("hook ran")
        return object.__getattribute__(self, name)


def test_database_error_texts_bypasses_exception_and_group_attribute_hooks() -> None:
    caused = _GuardedError("outer cause")
    BaseException.__dict__["__cause__"].__set__(caused, _violation())
    object.__setattr__(caused, "_armed", True)

    contextual = _GuardedError("outer context")
    BaseException.__dict__["__context__"].__set__(contextual, _violation())
    object.__setattr__(contextual, "_armed", True)

    grouped = _GuardedGroup("outer group", [_violation()])
    object.__setattr__(grouped, "_armed", True)

    with pytest.raises(RuntimeError, match="hook ran"):
        _ = caused.__cause__
    with pytest.raises(RuntimeError, match="hook ran"):
        _ = contextual.__context__
    with pytest.raises(RuntimeError, match="hook ran"):
        _ = grouped.exceptions

    assert privacy.database_error_texts(caused) == [_FIELDS]
    assert privacy.database_error_texts(contextual) == [_FIELDS]
    assert privacy.database_error_texts(grouped) == [_FIELDS]


def test_fixed_schema_line_suppresses_and_restores_even_on_exception() -> None:
    try:
        raise _violation()
    except IntegrityError:
        assert privacy.add_database_error(None, "info", {}) == {
            "database_error": _FIELDS
        }

        with privacy.fixed_schema_line():
            assert privacy.add_database_error(None, "info", {}) == {}

        with pytest.raises(RuntimeError, match="boom"):
            with privacy.fixed_schema_line():
                assert privacy.add_database_error(None, "info", {}) == {}
                raise RuntimeError("boom") from None

        assert privacy.add_database_error(None, "info", {}) == {
            "database_error": _FIELDS
        }
