from __future__ import annotations

import errno

import asyncpg
import psycopg
from sqlalchemy.exc import IntegrityError, OperationalError

from app.core import database_error_privacy as privacy


def test_error_with_sqlstate_omits_failure_kind_fallback() -> None:
    driver = ConnectionRefusedError(errno.ECONNREFUSED, "connection refused")
    driver.__dict__["sqlstate"] = "08006"
    error = OperationalError("SELECT 1", {}, driver)

    assert (
        privacy.database_error_text(error) == "ConnectionRefusedError: SQLSTATE 08006"
    )


def test_multiple_distinct_database_errors_are_joined_with_semicolon_space() -> None:
    first_driver = asyncpg.exceptions.UniqueViolationError("duplicate value")
    first_driver.__dict__.update(constraint_name="uq_users_login", table_name="users")
    first = IntegrityError("INSERT", {}, first_driver)
    second = psycopg.errors.NotNullViolation("null value")
    group = ExceptionGroup("multiple failures", [first, second])

    expected = (
        "UniqueViolationError: SQLSTATE 23505, constraint uq_users_login, table users"
        "; NotNullViolation: SQLSTATE 23502"
    )
    assert privacy.database_error_fields(group) == {"database_error": expected}
    hidden = privacy.hide_database_values_in_event(
        {}, {"exc_info": (type(group), group, None)}
    )
    assert hidden == {"extra": {"database_error": expected}}
