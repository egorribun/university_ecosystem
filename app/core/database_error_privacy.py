"""Hide the stored values that a database quotes in the text of its errors.

``hide_parameters`` keeps SQLAlchemy from printing the bound values, but the
message of the database itself still holds them: a unique violation says
``DETAIL:  Key (email)=(...) already exists.``, and a value that cannot be
converted is quoted in the first line. Only the text for logs and Sentry
changes; the exception keeps its message for the code that reads it.

Importing the module registers the Sentry part, so every process that logs has
it, whenever and however its Sentry client starts.
"""

from __future__ import annotations

import re
from datetime import datetime
from typing import Any

from sentry_sdk.scope import add_global_event_processor

# What follows each of these is, or may be, a value.
_VALUE_FOLLOWS = re.compile(
    r"(?:DETAIL|CONTEXT):  "
    r"|invalid input (?:syntax|value) for [^:\n]{1,100}: "
    r"|invalid input for query argument \$[0-9]{1,5}: "
    r"|(?:date/time field value|time zone displacement) out of range: "
    r"|malformed [a-z]{1,20} literal: "
    r'|(?:^|(?<=[:)] ))value (?=")'
)


def hide_database_values(text: str) -> str:
    """Cut a database error text where its values begin.

    A value may hold line breaks and anything else, so only the statement that
    SQLAlchemy appends, the last ``[SQL:`` block, is kept after the cut.
    """
    match = _VALUE_FOLLOWS.search(text)
    if match is None:
        return text
    statement = text.rfind("\n[SQL:", match.end())
    tail = text[statement:] if statement >= 0 else ""
    return f"{text[: match.end()]}[REDACTED]{tail}"


def _copy_without_values(value: Any, copies: dict[int, Any]) -> Any:
    """Copy an event value; the application's own objects stay unchanged."""
    from sentry_sdk._types import AnnotatedValue
    from sentry_sdk.utils import safe_repr

    if isinstance(value, str):
        return hide_database_values(value)
    if value is None or isinstance(value, bool | int | float | datetime):
        return value
    if isinstance(value, AnnotatedValue):
        return AnnotatedValue(_copy_without_values(value.value, copies), value.metadata)
    if id(value) in copies:
        return copies[id(value)]
    if isinstance(value, dict):
        mapping: dict[Any, Any] = {}
        copies[id(value)] = mapping
        for name, item in value.items():
            mapping[name] = _copy_without_values(item, copies)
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


# Global event processors also see transactions, which before_send does not.
add_global_event_processor(hide_database_values_in_event)
