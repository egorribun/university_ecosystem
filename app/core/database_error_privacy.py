"""Hide the stored values that a database quotes in the text of its errors.

``hide_parameters`` keeps SQLAlchemy from printing the bound values, but the
message of the database itself still holds them: a unique violation says
``DETAIL:  Key (email)=(...) already exists.``, and a value that cannot be
converted is quoted in the first line. Every exit that writes an error out
(logs, Sentry, spans, stored error columns) goes through this module; the
exception itself keeps its message for the code that reads it.

``configure_logging`` registers the Sentry part, so every process that
configures logging has it, whenever and however its Sentry client starts.
Importing this module must not import ``sentry_sdk``: that probes the network,
and offline tools such as Alembic import the logging module.
"""

from __future__ import annotations

import errno
import logging
import re
import socket
import ssl
import sys
from collections.abc import Iterator
from contextlib import contextmanager
from contextvars import ContextVar
from typing import Any

from sqlalchemy.exc import StatementError

_DRIVER_MODULES = ("psycopg", "asyncpg", "sqlite3", "sqlalchemy.dialects")

# The standard logger: app.core.logging imports this module.
_LOGGER = logging.getLogger(__name__)

# The classes that SQLAlchemy, psycopg and asyncpg put before the message of a
# database. What follows them may hold values, quoted or not.
_DATABASE_ERROR = re.compile(
    r"(?:\((?:psycopg|sqlite3|sqlalchemy)\.[\w.]+\) "
    r"|<class \\?'asyncpg\.[\w.]+\\?'>(?:: )?"
    r"|\b(?:psycopg\.errors|asyncpg\.exceptions(?:\._base)?|sqlalchemy\.exc)\.\w+: )+"
)
# What follows each of these is, or may be, a value, in any text.
_VALUE_FOLLOWS = re.compile(
    r"(?:DETAIL|CONTEXT):  "
    # The same headings of a server that speaks another language.
    r"|(?:\n|\\n)[^\W\d_]{2,20} ?:  "
    r"|invalid input (?:syntax|value) for [^:\n]{1,100}: "
    r"|invalid input for query argument \$[0-9]{1,5}: "
    r"|(?:date/time field value|time zone displacement) out of range: "
    r"|malformed [a-z]{1,20} literal: "
    r"""|(?:^|(?<=[:)] )|(?<=\(['"]))value (?=")"""
)


def hide_database_values(text: str, *, from_database: bool = False) -> str:
    """Cut a database error text where its values begin.

    A database can write a stored value anywhere in its message and with any
    punctuation, so no part of a message is kept: the cut follows the class of
    the error. ``from_database`` says that the whole text is a database message.
    Nothing after the cut is kept, the appended statement included.
    """
    if from_database:
        return "[REDACTED]" if text else text
    error = _DATABASE_ERROR.search(text)
    cut = None if error is None or error.end() == len(text) else error.end()
    heading = _VALUE_FOLLOWS.search(text)
    if heading is not None and (cut is None or heading.end() <= cut):
        cut = heading.end()
    return text if cut is None else f"{text[:cut]}[REDACTED]"


def is_database_type(name: str) -> bool:
    """Whether a module or qualified type name belongs to a database driver."""
    return name.startswith(_DRIVER_MODULES)


def _failure_kind(error: BaseException) -> str | None:
    """Name a failure without SQLSTATE by its exception classes and errno.

    The words are fixed here: the text of a driver may name a host, a user or a
    database, so none of it is used.
    """
    chain: list[BaseException] = []
    link: BaseException | None = error
    while link is not None and link not in chain:
        chain.append(link)
        link = link.__cause__ or link.__context__
    for item in chain:
        name = type(item).__name__
        # The order matters: these classes inherit from one another.
        if isinstance(item, ssl.SSLError):
            return "TLS failure"
        if isinstance(item, socket.gaierror):
            return "host name not resolved"
        if isinstance(item, ConnectionRefusedError):
            return "connection refused"
        if isinstance(item, ConnectionError) or name == "ConnectionDoesNotExistError":
            return "connection closed"
        if isinstance(item, TimeoutError) or "Timeout" in name:
            return "timeout"
        code = item.errno if isinstance(item, OSError) else None
        if code is not None and code in errno.errorcode:
            return f"system error {errno.errorcode[code]}"
    names = {type(item).__name__ for item in chain}
    if "OperationalError" in names:
        return "connection or server failure"
    if "InterfaceError" in names:
        return "driver interface failure"
    return None


def database_error_text(error: BaseException) -> str | None:
    """Describe a database error by its fields; ``None`` for other errors.

    The class, SQLSTATE and the names of the constraint, table and column hold
    no stored value. The message is never read: an error without SQLSTATE also
    gets the kind of its failure.
    """
    kind = type(error)
    if not (
        issubclass(kind, StatementError)
        or any(is_database_type(base.__module__) for base in kind.__mro__)
    ):
        return None
    try:
        return _describe(error)
    except Exception:  # RZ-22-01-JUSTIFIED: fail-closed privacy fallback; an error that cannot be read must neither replace itself nor break the line that reports it
        return f"{kind.__name__}: fields unreadable"


def _describe(error: BaseException) -> str:
    original = getattr(error, "orig", None) or error
    driver = original.__cause__ or original
    sources = (original, driver, getattr(original, "diag", None))
    fields: dict[str, str] = {}
    for label, attribute in (
        ("SQLSTATE", "sqlstate"),
        ("constraint", "constraint_name"),
        ("table", "table_name"),
        ("column", "column_name"),
    ):
        for source in sources:
            value = getattr(source, attribute, None)
            if isinstance(value, str) and value:
                fields[label] = value
                break
    name = type(driver).__name__
    details = [f"{label} {value}" for label, value in fields.items()]
    if "SQLSTATE" not in fields:
        kind_of_failure = _failure_kind(driver)
        if kind_of_failure:
            details.append(kind_of_failure)
    return f"{name}: {', '.join(details)}" if details else name


def database_error_texts(error: BaseException) -> list[str]:
    """Describe every database error that ``error`` is, wraps or groups."""
    found: dict[str, None] = {}
    pending: list[BaseException | None] = [error]
    seen: set[int] = set()
    while pending:
        item = pending.pop(0)
        if item is None or id(item) in seen:
            continue
        seen.add(id(item))
        described = database_error_text(item)
        if described is not None:
            found[described] = None
        # The descriptors of the base classes: no hook of the exception runs.
        for link in ("__cause__", "__context__"):
            pending.append(BaseException.__dict__[link].__get__(item))
        if issubclass(type(item), BaseExceptionGroup):
            pending += BaseExceptionGroup.__dict__["exceptions"].__get__(item)
    return list(found)


def safe_error_text(error: BaseException) -> str:
    """The text of an error that may be stored or shown.

    The fields of a wrapped database error stand before the text, so that a
    later cut of the same text keeps them.
    """
    described = database_error_text(error)
    if described is not None:
        return described
    text = hide_database_values(str(error))
    wrapped = database_error_texts(error)
    return f"{'; '.join(wrapped)} | {text}" if wrapped else text


def database_error_fields(error: BaseException | None) -> dict[str, str]:
    """The log field of the database errors in ``error``; empty without any."""
    described = [] if error is None else database_error_texts(error)
    return {"database_error": "; ".join(described)} if described else {}


# True while a line with a fixed schema is written (ADR-012).
_FIXED_SCHEMA_LINE: ContextVar[bool] = ContextVar("fixed_schema_line", default=False)


@contextmanager
def fixed_schema_line() -> Iterator[None]:
    """Keep the database error being handled out of a line with a fixed schema.

    The renderers drop other fields themselves, but the exported record of the
    line is built apart from them.
    """
    token = _FIXED_SCHEMA_LINE.set(True)
    try:
        yield
    finally:
        _FIXED_SCHEMA_LINE.reset(token)


def add_database_error(
    logger: Any, method_name: str, event_dict: dict[str, Any]
) -> dict[str, Any]:
    """Log processor: name the database error that is being handled.

    A call that passes the text of the error shows only its class, so every line
    written while such an error is handled gets its value-free fields.
    """
    if _FIXED_SCHEMA_LINE.get():
        return event_dict
    for name, value in database_error_fields(sys.exception()).items():
        event_dict.setdefault(name, value)
    return event_dict


def _copy_without_values(value: Any, copies: dict[int, Any]) -> Any:
    """Copy an event value; the application's own objects stay unchanged."""
    from sentry_sdk._types import AnnotatedValue
    from sentry_sdk.utils import safe_repr

    if isinstance(value, str):
        return hide_database_values(value)
    if isinstance(value, AnnotatedValue):
        return AnnotatedValue(_copy_without_values(value.value, copies), value.metadata)
    if id(value) in copies:
        return copies[id(value)]
    if isinstance(value, dict):
        mapping: dict[Any, Any] = {}
        copies[id(value)] = mapping
        for name, item in value.items():
            mapping[name] = _copy_without_values(item, copies)
        # An exception of a driver: all of its value is a database message.
        message = value.get("value")
        if isinstance(message, str) and is_database_type(str(value.get("module"))):
            mapping["value"] = hide_database_values(message, from_database=True)
        return mapping
    if isinstance(value, list | tuple):
        items: list[Any] = []
        copies[id(value)] = items
        items.extend(_copy_without_values(item, copies) for item in value)
        return items
    # Sentry turns any other object, an exception in the log parameters for
    # example, into its representation after the event processors have run.
    text = safe_repr(value)
    cleaned = hide_database_values(text)
    return value if cleaned == text else cleaned


def hide_database_values_in_event(event: Any, hint: Any) -> Any:
    """Sentry event processor: the same cut for every text of an event.

    The cut leaves no database message, so the fields of the captured error are
    added: they name the constraint, table and column. A processor that raises is
    skipped and the event would leave as it came in, so an event that cannot be
    cleaned is dropped.
    """
    try:
        cleaned = _copy_without_values(event, {})
        # "exc_info" is None for a capture outside an except block.
        error = (hint.get("exc_info") or (None, None))[1]
        described = [] if error is None else database_error_texts(error)
        if described:
            cleaned.setdefault("extra", {})["database_error"] = "; ".join(described)
    except Exception as failure:  # RZ-22-01-JUSTIFIED: fail-closed privacy fallback; None drops the event, a raise would send it uncleaned
        _LOGGER.warning(
            "sentry event dropped: it could not be cleaned (%s)",
            type(failure).__name__,
        )
        return None
    return cleaned


def register_sentry_processor() -> None:
    """Scrub every Sentry event of this process; a second call changes nothing."""
    from sentry_sdk.scope import add_global_event_processor, global_event_processors

    # Global event processors also see transactions, which before_send does not.
    if hide_database_values_in_event not in global_event_processors:
        add_global_event_processor(hide_database_values_in_event)
