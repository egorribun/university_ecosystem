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

import re
from typing import Any

from sqlalchemy.exc import StatementError

_DRIVER_MODULES = ("psycopg", "asyncpg", "sqlite3", "sqlalchemy.dialects")

# The text of an SQLAlchemy or driver error starts here: from this point on a
# quoted text is a value unless it names a part of the schema.
_DATABASE_ERROR = re.compile(
    r"\((?:psycopg|sqlite3|sqlalchemy)\.[\w.]+\) "
    r"|<class \\?'asyncpg\."
    r"|\b(?:psycopg\.errors|asyncpg\.exceptions(?:\._base)?|sqlalchemy\.exc)\.\w+: "
)
# A quotation mark; an apostrophe inside a word is not one.
_QUOTE = re.compile(r"""\\?"|«|(?<![^\W\d_])\\?'""")
# What a quote follows when it does not open a value: the name of a part of the
# schema, the class of an exception or the file of a traceback line.
_NAME_FOLLOWS = re.compile(r"(?:\b(?:constraint|relation|table|column|File)|<class) $")
# The quote that opens the text inside a representation: ``Error('...``.
_REPR_OPENING = re.compile(r"\w\($")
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
# Where the statement that SQLAlchemy appends may begin, also inside a
# representation. A stored value can hold the same characters.
_STATEMENT = re.compile(r"(?:\n|\\n)\[SQL:")


def _quoted_value_start(text: str, position: int, end: int) -> int | None:
    """Where the first quoted value between the two positions begins, if any."""
    while (quote := _QUOTE.search(text, position, end)) is not None:
        before = text[max(0, quote.start() - 16) : quote.start()]
        position = quote.end()
        if _NAME_FOLLOWS.search(before):
            closing = text.find(quote.group(), position, end)
            if closing < 0:
                return position
            position = closing + len(quote.group())
        elif not _REPR_OPENING.search(before):
            return position
    return None


def hide_database_values(text: str, *, from_database: bool = False) -> str:
    """Cut a database error text where its values begin.

    Nothing after the cut is kept, the appended statement included: a stored
    value may hold line breaks and anything else, so no later part of the text
    is surely not a value. ``from_database`` says that the whole text is a
    database message.
    """
    error = _DATABASE_ERROR.search(text)
    statement = _STATEMENT.search(text)
    end = len(text) if statement is None else statement.start()
    start = 0 if from_database else None if error is None else error.end()
    cut = None
    if start is not None:
        # The message before the statement first, so that an unclosed name in it
        # does not end at a quote of the statement. A chained or forged text can
        # quote a value after the marker, so the rest is searched too.
        cut = _quoted_value_start(text, start, end)
        if cut is None:
            cut = _quoted_value_start(text, end, len(text))
    heading = _VALUE_FOLLOWS.search(text)
    if heading is not None and (cut is None or heading.end() <= cut):
        cut = heading.end()
    return text if cut is None else f"{text[:cut]}[REDACTED]"


def is_database_type(name: str) -> bool:
    """Whether a module or qualified type name belongs to a database driver."""
    return name.startswith(_DRIVER_MODULES)


def database_error_text(error: BaseException) -> str | None:
    """Describe a database error without its message; ``None`` for other errors.

    The class, SQLSTATE and the names of the constraint, table and column hold
    no stored value. An error without SQLSTATE keeps its scrubbed message.
    """
    kind = type(error)
    if not (
        issubclass(kind, StatementError)
        or any(is_database_type(base.__module__) for base in kind.__mro__)
    ):
        return None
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
    if "SQLSTATE" not in fields:
        return hide_database_values(str(error), from_database=True)
    described = ", ".join(f"{label} {value}" for label, value in fields.items())
    return f"{type(driver).__name__}: {described}"


def safe_error_text(error: BaseException) -> str:
    """The text of an error that may be stored or shown."""
    described = database_error_text(error)
    return hide_database_values(str(error)) if described is None else described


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
    """Sentry event processor: the same cut for every text of an event."""
    return _copy_without_values(event, {})


def register_sentry_processor() -> None:
    """Scrub every Sentry event of this process; a second call changes nothing."""
    from sentry_sdk.scope import add_global_event_processor, global_event_processors

    # Global event processors also see transactions, which before_send does not.
    if hide_database_values_in_event not in global_event_processors:
        add_global_event_processor(hide_database_values_in_event)
