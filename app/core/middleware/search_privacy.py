"""Keep the search text out of traces and error reports.

A search box puts its text in the query string: ``q`` for the unified search and
the pages with a box of their own, ``search`` and ``location`` (``loc`` in the
page address) for events and ``full_name`` for people; ``query`` is hidden too,
as a common name a caller may send. Access logs are filtered at the edge; this covers the two other
places a request URL is exported from this process: the OpenTelemetry server
span and the Sentry event, including the ``Referer`` header of a request made
from a page whose address carries the text, also when that address is encoded
into another one, as a sign-in redirect carries the page it returns to.
"""

from __future__ import annotations

import re
from typing import TYPE_CHECKING, Any
from urllib.parse import unquote_plus

import sentry_sdk
from opentelemetry import trace
from sentry_sdk._types import AnnotatedValue
from starlette.datastructures import Headers

if TYPE_CHECKING:
    from collections.abc import Callable

    from opentelemetry.trace import Span
    from sentry_sdk._types import Event, Hint
    from starlette.types import ASGIApp, Receive, Scope, Send

# The one list of query parameters that carry typed words, in any letter case.
SEARCH_TEXT_PARAMETERS = ("q", "search", "query", "full_name", "location", "loc")
_NAMES = "|".join(SEARCH_TEXT_PARAMETERS)
_HIDDEN = r"\1REDACTED"
# Longer than any address the servers accept. The expressions below keep memory
# for every character of a value, so a longer text is cut first: what is past the
# cut is not reported at all.
_LIMIT = 64 * 1024
_CUT = "[TRUNCATED]"
# An address as a browser sends it: the value ends at the next separator.
_ADDRESS_PARAMETER = re.compile(
    rf"([?&](?:{_NAMES})(?:=|%(?:25){{0,3}}3D))[^&#\"\s]*", re.IGNORECASE
)
# The same inside a percent-encoded return address: the value ends at that
# address's own separator, which is encoded too. An address may be encoded
# again on its way (up to four times here); the value then runs to a separator
# encoded once or not at all, so that nothing typed is left over. The "=" after
# the name may have stayed as it is.
_ENCODED_PARAMETER = re.compile(
    rf"(%(?:25){{0,3}}(?:3F|26)(?:{_NAMES})(?:%(?:25){{0,3}}3D|=))"
    r"(?:(?!%26|%23)[^&#\"\s])*",
    re.IGNORECASE,
)
# A breadcrumb holds the text already decoded, so where it ends is unknown.
_DECODED_PARAMETER = re.compile(
    rf"((?:^|[?&])(?:{_NAMES})=).*", re.DOTALL | re.IGNORECASE
)
_URL_ATTRIBUTES = ("http.url", "http.target", "url.full")
_QUERY_ATTRIBUTE = "url.query"


def _mark_cut(hidden: str, text: str) -> str:
    return hidden + _CUT if len(text) > _LIMIT else hidden


def redact_query(query: str) -> str:
    """Hide the value of every search parameter in an encoded query string."""
    pairs = query[:_LIMIT].split("&")
    for index, pair in enumerate(pairs):
        name, separator, _ = pair.partition("=")
        if separator and unquote_plus(name).lower() in SEARCH_TEXT_PARAMETERS:
            pairs[index] = f"{name}=REDACTED"
    plain = _ADDRESS_PARAMETER.sub(_HIDDEN, f"?{'&'.join(pairs)}")[1:]
    return _mark_cut(_ENCODED_PARAMETER.sub(_HIDDEN, plain), query)


def _hide_addresses(text: str) -> str:
    """Hide the text in plain addresses and in ones encoded into another."""
    plain = _ADDRESS_PARAMETER.sub(_HIDDEN, text[:_LIMIT])
    return _mark_cut(_ENCODED_PARAMETER.sub(_HIDDEN, plain), text)


def _carries_text(scope: Scope) -> tuple[str | None, bool]:
    """The request's query without the text, and whether its Referer has any."""
    sent = scope.get("query_string", b"").decode("latin-1")
    query = redact_query(sent)
    referer = Headers(scope=scope).get("referer", "")
    return (
        query if query != sent else None,
        _hide_addresses(referer) != referer,
    )


def _rewrite_span(span: Span, query: str) -> None:
    """Replace the query the instrumentation has put on the server span."""
    attributes = getattr(span, "attributes", None) or {}
    for name in _URL_ATTRIBUTES:
        value = attributes.get(name)
        if isinstance(value, str) and "?" in value:
            span.set_attribute(name, f"{value.partition('?')[0]}?{query}")
    if _QUERY_ATTRIBUTE in attributes:
        span.set_attribute(_QUERY_ATTRIBUTE, query)


def _entries(event: Event, section: str) -> list[Any]:
    """The ``values`` of an event section, or nothing when it is absent."""
    content: Any = event.get(section)
    if isinstance(content, AnnotatedValue):  # Sentry's truncation wrapper
        content = content.value
    return (content or {}).get("values") or []


def _drop_frame_variables(event: Event) -> None:
    """Locals of the search handlers hold the text under any name."""
    for section in ("exception", "threads"):
        for entry in _entries(event, section):
            for frame in (entry.get("stacktrace") or {}).get("frames") or []:
                frame.pop("vars", None)


def _redact_breadcrumbs(event: Event) -> None:
    for crumb in _entries(event, "breadcrumbs"):
        for holder in (crumb, crumb.get("data") or {}):
            for name, value in holder.items():
                if isinstance(value, str):
                    holder[name] = _DECODED_PARAMETER.sub(_HIDDEN, value)


def _redact_addresses(value: Any, copies: dict[int, Any]) -> Any:
    """A copy with the text hidden in every address, headers and locals alike.

    An event holds the application's own objects (a logger's ``extra``, the data
    of a breadcrumb), so nothing is changed in place. ``copies`` keeps what has
    been copied: an object may contain itself.
    """
    if isinstance(value, str):
        return _hide_addresses(value)
    if isinstance(value, AnnotatedValue):
        return AnnotatedValue(_redact_addresses(value.value, copies), value.metadata)
    if not isinstance(value, dict | list | tuple):
        return value
    if id(value) in copies:
        return copies[id(value)]
    if isinstance(value, dict):
        mapping: dict[Any, Any] = {}
        copies[id(value)] = mapping
        for name, item in value.items():
            mapping[name] = _redact_addresses(item, copies)
        return mapping
    items: list[Any] = []
    copies[id(value)] = items
    items.extend(_redact_addresses(item, copies) for item in value)
    return items


def _event_processor(query: str | None) -> Callable[[Event, Hint], Event]:
    """``query`` is the request's own, already redacted, when it had the text."""

    def process(event: Event, hint: Hint) -> Event:
        # Everything below changes the copy only.
        copied: Event = _redact_addresses(event, {})
        if query is not None:
            request: Any = copied.get("request") or {}
            if "query_string" in request:
                request["query_string"] = query
            _drop_frame_variables(copied)
            _redact_breadcrumbs(copied)
        return copied

    return process


def _protect(scope: Scope) -> None:
    query, in_referer = _carries_text(scope)
    if query is None and not in_referer:
        return
    if query is not None:
        _rewrite_span(trace.get_current_span(), query)
    # The Sentry ASGI integration gives every request an isolation scope; without
    # a client there is none, and a processor would outlive the request.
    if sentry_sdk.get_client().is_active():
        sentry_sdk.get_isolation_scope().add_event_processor(_event_processor(query))


class SearchTextPrivacyMiddleware:
    """Hide the search text from the request's span and error reports."""

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] == "http":
            _protect(scope)
        await self.app(scope, receive, send)
