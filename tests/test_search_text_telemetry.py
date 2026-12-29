"""The search text reaches neither an exported span nor an error report."""

from __future__ import annotations

import logging
import tracemalloc
import uuid
from collections.abc import Callable, Iterator
from typing import Any
from unittest.mock import AsyncMock

import httpx
import pytest
import sentry_sdk
from fastapi import FastAPI
from opentelemetry import trace
from opentelemetry.instrumentation.fastapi import FastAPIInstrumentor
from opentelemetry.sdk.trace import ReadableSpan, TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import (
    InMemorySpanExporter,
)
from sentry_sdk._types import AnnotatedValue
from sentry_sdk.envelope import Envelope
from sentry_sdk.integrations.fastapi import FastApiIntegration
from sentry_sdk.integrations.logging import LoggingIntegration
from sentry_sdk.integrations.starlette import StarletteIntegration
from sentry_sdk.transport import Transport
from sqlalchemy.exc import OperationalError

import app.core.middleware.search_privacy as search_privacy
import app.core.observability as observability
from app.core.config import settings
from app.core.middleware.search_privacy import (
    SEARCH_TEXT_PARAMETERS,
    SearchTextPrivacyMiddleware,
    _hide_addresses,
    redact_query,
)
from app.core.middleware.setup import configure_middleware
from app.repositories import chat_repository

TYPED = "zzanna"
SEARCH = f"/api/v1/search?q={TYPED}+petrov%26{TYPED}&limit=8"
REFERER = f"http://testserver/news?tab=1&q={TYPED}+petrov&faq=2"
HIDDEN_REFERER = "http://testserver/news?tab=1&q=REDACTED&faq=2"


@pytest.mark.parametrize(
    ("sent", "kept"),
    [
        ("q=anna&limit=8", "q=REDACTED&limit=8"),
        ("type=all&q=anna%26petrov", "type=all&q=REDACTED"),
        ("q=one&q=two", "q=REDACTED&q=REDACTED"),
        ("%71=anna", "%71=REDACTED"),
        ("q=", "q=REDACTED"),
        ("search=anna&page=2", "search=REDACTED&page=2"),
        ("query=anna", "query=REDACTED"),
        ("role=teacher&full_name=anna+p", "role=teacher&full_name=REDACTED"),
        ("location=hall+a&loc=b", "location=REDACTED&loc=REDACTED"),
        # A sign-in redirect carries the address it returns to, percent-encoded.
        (
            "redirect=%2Fnews%3Fq%3Danna%26page%3D2",
            "redirect=%2Fnews%3Fq%3DREDACTED%26page%3D2",
        ),
        (
            "redirect=%2fnews%3fpage%3d2%26full_name%3danna+p%23a&x=1",
            "redirect=%2fnews%3fpage%3d2%26full_name%3dREDACTED%23a&x=1",
        ),
        (
            "Q=anna&Full_Name=p&SEARCH=z",
            "Q=REDACTED&Full_Name=REDACTED&SEARCH=REDACTED",
        ),
        # A return address encoded again keeps nothing of the typed words.
        (
            "redirect=%252Fnews%253Fq%253Danna%252526petrov%2526page%253D2&x=1",
            "redirect=%252Fnews%253Fq%253DREDACTED&x=1",
        ),
        (
            "redirect=%2525252Fnews%2525253Floc%2525253Danna%26page%3D2",
            "redirect=%2525252Fnews%2525253Floc%2525253DREDACTED%26page%3D2",
        ),
        # The "=" may have stayed as it is inside a return address.
        (
            "redirect=%2Fnews%3Fq=anna%26page%3D2",
            "redirect=%2Fnews%3Fq=REDACTED%26page%3D2",
        ),
        ("redirect=%252Fnews%253Floc=anna", "redirect=%252Fnews%253Floc=REDACTED"),
        # Unencoded nested addresses still hide search values inside them.
        ("next=/events?search=alice", "next=/events?search=REDACTED"),
        ("next=/events?SEARCH=alice#top", "next=/events?SEARCH=REDACTED#top"),
        ("next=/news?page=1&q=alice", "next=/news?page=1&q=REDACTED"),
        (
            "next=/events?page=1%26search=alice",
            "next=/events?page=1%26search=REDACTED",
        ),
        # Unencoded separator with percent-encoded equals signs still hides values.
        ("next=/events?search%3Dalice", "next=/events?search%3DREDACTED"),
        ("next=/events?search%3Dalice%26page%3D2", "next=/events?search%3DREDACTED"),
        ("next=/events?search%253Dalice", "next=/events?search%253DREDACTED"),
        ("next=/events?search=R%26D&page=2", "next=/events?search=REDACTED&page=2"),
        ("search%3Dalice", "search%3DREDACTED"),
        ("q%3Dalice&page=2", "q%3DREDACTED&page=2"),
        (
            "next=/events?search%2525253Dalice",
            "next=/events?search%2525253DREDACTED",
        ),
        # Five times over is past the bound.
        (
            "redirect=%252525252Fnews%252525253Fq%252525253Danna",
            "redirect=%252525252Fnews%252525253Fq%252525253Danna",
        ),
        ("faq=anna&research=2&q&name=b", "faq=anna&research=2&q&name=b"),
        ("", ""),
    ],
)
def test_only_the_values_of_search_parameters_are_hidden(sent: str, kept: str) -> None:
    assert redact_query(sent) == kept


_LIMIT = 64 * 1024
_FIVE_MB = 5 * 1024 * 1024


@pytest.mark.parametrize(
    ("head", "unit"),
    [
        ("x=%3Fq%3D", "a"),
        ("x=%3Fq%3D", "%25"),
        ("x=?q%25", "%25"),
        ("", "%25"),
        ("", "q=&"),
        ("", "?q=a&"),
        ("", "&"),
        ("", "%3Fq%3Da%26"),
    ],
)
@pytest.mark.parametrize("hide", [redact_query, _hide_addresses])
def test_an_over_long_address_takes_little_memory(
    hide: Callable[[str], str], head: str, unit: str
) -> None:
    value = head + unit * (_FIVE_MB // len(unit))

    tracemalloc.start()
    try:
        hidden = hide(value)
        peak = tracemalloc.get_traced_memory()[1]
    finally:
        tracemalloc.stop()

    assert peak < 32 * 1024 * 1024
    assert hidden.endswith("[TRUNCATED]")
    assert len(hidden) < 4 * _LIMIT


@pytest.mark.parametrize(
    "parameter", ["&q=", "&full_name=", "%26q%3D", "%253Floc%253D", "%3Fq="]
)
@pytest.mark.parametrize("hide", [redact_query, _hide_addresses])
def test_no_typed_word_gets_past_the_cut(
    hide: Callable[[str], str], parameter: str
) -> None:
    tail = f"?page=1{parameter}{TYPED}"
    # The cut falls before, inside and after the parameter and its value.
    for before in range(_LIMIT - len(tail) - 1, _LIMIT + 2):
        hidden = hide("a" * before + tail + "a" * 100)
        assert TYPED[:1] not in hidden.replace("[TRUNCATED]", "")


def test_an_address_of_the_limit_is_not_cut() -> None:
    value = "a" * _LIMIT
    assert redact_query(value) == value
    assert _hide_addresses(value) == value


class _NewConventionAttributes:
    """Put the newer URL attributes on the span, as an opted-in SDK would."""

    def __init__(self, app: Any) -> None:
        self.app = app

    async def __call__(self, scope: Any, receive: Any, send: Any) -> None:
        span = trace.get_current_span()
        query = scope["query_string"].decode()
        span.set_attribute("url.query", query)
        span.set_attribute("url.full", f"http://testserver{scope['path']}?{query}")
        await self.app(scope, receive, send)


def _application(*, new_convention: bool = False) -> FastAPI:
    app = FastAPI()

    @app.get("/api/v1/search")
    async def search(q: str) -> dict[str, str]:
        return {}

    app.add_middleware(SearchTextPrivacyMiddleware)
    if new_convention:
        app.add_middleware(_NewConventionAttributes)
    return app


async def _get(app: FastAPI, url: str, **headers: str) -> None:
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app, raise_app_exceptions=False),
        base_url="http://testserver",
    ) as client:
        await client.get(url, headers=headers)


@pytest.fixture
def traced() -> Iterator[tuple[InMemorySpanExporter, Any]]:
    exporter = InMemorySpanExporter()
    provider = TracerProvider()
    provider.add_span_processor(SimpleSpanProcessor(exporter))
    instrumented: list[FastAPI] = []

    def instrument(app: FastAPI) -> FastAPI:
        FastAPIInstrumentor.instrument_app(app, tracer_provider=provider)
        instrumented.append(app)
        return app

    yield exporter, instrument
    for app in instrumented:
        FastAPIInstrumentor.uninstrument_app(app)
    provider.shutdown()


def _server_attributes(spans: tuple[ReadableSpan, ...]) -> dict[str, Any]:
    (server,) = [span for span in spans if span.kind == trace.SpanKind.SERVER]
    return dict(server.attributes or {})


async def test_the_exported_server_span_holds_no_search_text(traced) -> None:
    exporter, instrument = traced
    await _get(instrument(_application()), SEARCH, referer=REFERER)

    spans = exporter.get_finished_spans()
    assert TYPED not in "".join(span.to_json() for span in spans)
    assert _server_attributes(spans)["http.url"] == (
        "http://testserver/api/v1/search?q=REDACTED&limit=8"
    )


async def test_the_newer_url_attributes_are_hidden_too(traced) -> None:
    exporter, instrument = traced
    await _get(instrument(_application(new_convention=True)), SEARCH)

    spans = exporter.get_finished_spans()
    assert TYPED not in "".join(span.to_json() for span in spans)
    attributes = _server_attributes(spans)
    assert attributes["url.query"] == "q=REDACTED&limit=8"
    assert attributes["url.full"] == (
        "http://testserver/api/v1/search?q=REDACTED&limit=8"
    )


async def test_unencoded_nested_search_parameters_are_hidden_in_spans(traced) -> None:
    exporter, instrument = traced
    await _get(
        instrument(_application(new_convention=True)),
        "/api/v1/search?next=/events?search=alice",
    )

    spans = exporter.get_finished_spans()
    assert "alice" not in "".join(span.to_json() for span in spans)
    attributes = _server_attributes(spans)
    assert "search=REDACTED" in attributes["url.query"]
    assert "alice" not in attributes["url.query"]
    assert "search=REDACTED" in attributes["url.full"]
    assert "alice" not in attributes["url.full"]
    if "http.url" in attributes:
        assert "search=REDACTED" in attributes["http.url"]
        assert "alice" not in attributes["http.url"]


def test_hide_addresses_redacts_encoded_equals_and_keeps_full_value_redacted() -> None:
    assert (
        _hide_addresses("http://testserver/login?next=/events?search%3Dalice")
        == "http://testserver/login?next=/events?search%3DREDACTED"
    )
    assert (
        _hide_addresses("http://testserver/events?search=R%26D&page=2")
        == "http://testserver/events?search=REDACTED&page=2"
    )


async def test_a_request_without_search_text_keeps_its_url(traced) -> None:
    exporter, instrument = traced
    app = _application()

    @app.get("/api/v1/news")
    async def news() -> dict[str, str]:
        return {}

    await _get(instrument(app), "/api/v1/news?faq=a%26b&limit=8")

    assert _server_attributes(exporter.get_finished_spans())["http.url"] == (
        "http://testserver/api/v1/news?faq=a&b&limit=8"
    )


class _Capture(Transport):
    def __init__(self) -> None:
        super().__init__({})
        self.envelopes: list[Envelope] = []

    def capture_envelope(self, envelope: Envelope) -> None:
        self.envelopes.append(envelope)

    def payloads(self, kind: str) -> list[dict[str, Any]]:
        return [
            item.payload.json
            for envelope in self.envelopes
            for item in envelope.items
            if item.headers.get("type") == kind
        ]

    def sent(self) -> bytes:
        return b"".join(envelope.serialize() for envelope in self.envelopes)


@pytest.fixture
def reported() -> Iterator[_Capture]:
    capture = _Capture()
    sentry_sdk.init(
        dsn="https://public@localhost/1",
        transport=capture,
        traces_sample_rate=1.0,
        send_default_pii=False,
        default_integrations=False,
        auto_enabling_integrations=False,
        integrations=[StarletteIntegration(), FastApiIntegration()],
    )
    try:
        yield capture
    finally:
        sentry_sdk.get_client().close(timeout=0)
        sentry_sdk.get_global_scope().set_client(None)


def _failing_application() -> FastAPI:
    app = FastAPI()

    @app.get("/api/v1/search")
    async def search(q: str) -> None:
        sentry_sdk.add_breadcrumb(
            message=f"looking up /api/v1/search?q={q}",
            data={"url": f"/api/v1/search?q={q}&limit=8", "http.query": f"q={q}"},
        )
        sentry_sdk.add_breadcrumb(message="index asked", data={"attempt": 1})
        raise RuntimeError("search failed")

    @app.get("/api/v1/users/me")
    async def me() -> None:
        page_size = 20
        raise RuntimeError(f"profile failed at {page_size}")

    app.add_middleware(SearchTextPrivacyMiddleware)
    return app


async def test_an_error_report_holds_no_search_text(reported: _Capture) -> None:
    await _get(_failing_application(), SEARCH, referer=REFERER)

    assert TYPED.encode() not in reported.sent()
    (error,) = reported.payloads("event")
    assert error["request"]["query_string"] == "q=REDACTED&limit=8"
    assert error["request"]["url"] == "http://testserver/api/v1/search"
    assert error["request"]["headers"]["referer"] == HIDDEN_REFERER
    assert [crumb["message"] for crumb in error["breadcrumbs"]["values"]] == [
        "looking up /api/v1/search?q=REDACTED",
        "index asked",
    ]
    # The stack is still there, without the values of its locals.
    frames = error["exception"]["values"][-1]["stacktrace"]["frames"]
    assert frames[-1]["function"] == "search"
    assert all("vars" not in frame for frame in frames)

    (transaction,) = reported.payloads("transaction")
    assert transaction["request"]["query_string"] == "q=REDACTED&limit=8"


@pytest.mark.parametrize("name", SEARCH_TEXT_PARAMETERS)
async def test_every_search_parameter_stays_out_of_span_and_report(
    name: str, reported: _Capture, traced
) -> None:
    exporter, instrument = traced
    app = FastAPI()

    @app.get("/api/v1/items")
    async def items() -> None:
        sentry_sdk.add_breadcrumb(message=f"{name}={TYPED} petrov")
        raise RuntimeError(f"cannot list /api/v1/items?{name}={TYPED}")

    app.add_middleware(SearchTextPrivacyMiddleware)

    await _get(
        instrument(app),
        f"/api/v1/items?{name}={TYPED}&limit=8",
        referer=f"http://testserver/list?{name}={TYPED}",
    )

    spans = exporter.get_finished_spans()
    assert _server_attributes(spans)["http.url"] == (
        f"http://testserver/api/v1/items?{name}=REDACTED&limit=8"
    )
    (error,) = reported.payloads("event")
    assert error["request"]["query_string"] == f"{name}=REDACTED&limit=8"
    assert error["request"]["headers"]["referer"] == (
        f"http://testserver/list?{name}=REDACTED"
    )
    assert error["breadcrumbs"]["values"][-1]["message"] == f"{name}=REDACTED"
    # An address quoted in an error message is hidden from the report. The span's
    # own "exception" event is written outside this middleware and not checked.
    assert TYPED.encode() not in reported.sent()


async def test_the_parameter_name_is_matched_in_any_letter_case(
    reported: _Capture,
) -> None:
    await _get(
        _failing_application(),
        "/api/v1/users/me",
        referer=f"http://testserver/news?Q={TYPED}&Location={TYPED}",
    )

    assert TYPED.encode() not in reported.sent()
    (error,) = reported.payloads("event")
    assert error["request"]["headers"]["referer"] == (
        "http://testserver/news?Q=REDACTED&Location=REDACTED"
    )


async def test_the_objects_the_application_logged_are_not_changed() -> None:
    """``extra`` and breadcrumb data reach the event as the caller's own objects."""
    capture = _Capture()
    address = f"/news?q={TYPED}"
    held: dict[str, Any] = {"address": address, "list": [address], "pair": (address,)}
    held["self"] = held
    crumb_data: dict[str, Any] = {"url": address, "nested": {"url": address}}
    app = FastAPI()

    @app.get("/api/v1/search")
    async def search(q: str) -> None:
        sentry_sdk.add_breadcrumb(message="looked up", data=crumb_data)
        logging.getLogger("tests.search").error("search failed", extra={"seen": held})

    app.add_middleware(SearchTextPrivacyMiddleware)
    sentry_sdk.init(
        dsn="https://public@localhost/1",
        transport=capture,
        default_integrations=False,
        auto_enabling_integrations=False,
        integrations=[
            StarletteIntegration(),
            FastApiIntegration(),
            LoggingIntegration(),
        ],
    )
    try:
        await _get(app, f"/api/v1/search?q={TYPED}")
        (error,) = capture.payloads("event")
        sent = capture.sent()
    finally:
        sentry_sdk.get_client().close(timeout=0)
        sentry_sdk.get_global_scope().set_client(None)

    assert TYPED.encode() not in sent
    assert error["extra"]["seen"]["address"] == "/news?q=REDACTED"
    assert error["extra"]["seen"]["pair"] == ["/news?q=REDACTED"]
    assert held["address"] == address
    assert held["list"] == [address]
    assert held["pair"] == (address,)
    assert held["self"] is held
    assert crumb_data == {"url": address, "nested": {"url": address}}


@pytest.mark.parametrize(
    "value",
    [
        # What encodeURIComponent leaves as it is, and `: $ , +` as axios sends them.
        "O'Brien(b)!c*d~e-f_g.h:i$j,k+l",
        # The same words after encodeURIComponent: the apostrophe stays raw.
        "O'Brien(b)!c*d~e-f_g.h%3Ai%24j%2Ck%2Bl",
    ],
)
async def test_punctuation_never_ends_the_hidden_value(
    reported: _Capture, value: str
) -> None:
    await _get(
        _failing_application(),
        "/api/v1/users/me",
        referer=f"http://testserver/news?q={value}&page=2",
    )

    assert b"Brien" not in reported.sent()
    (error,) = reported.payloads("event")
    assert error["request"]["headers"]["referer"] == (
        "http://testserver/news?q=REDACTED&page=2"
    )


async def test_a_return_address_in_the_referer_is_hidden(
    reported: _Capture,
) -> None:
    address = "http://testserver/login?redirect=%2Fnews%3Fq%3D"

    await _get(
        _failing_application(),
        "/api/v1/users/me",
        # As the router writes it: the value is encoded twice, its name once.
        referer=f"{address}O%2527Brien%2B%2528b%2529%2526c%26page%3D2",
    )

    assert b"Brien" not in reported.sent()
    (error,) = reported.payloads("event")
    assert error["request"]["headers"]["referer"] == f"{address}REDACTED%26page%3D2"


async def test_a_page_address_in_the_referer_is_hidden_on_other_requests(
    reported: _Capture,
) -> None:
    await _get(_failing_application(), "/api/v1/users/me", referer=REFERER)

    assert TYPED.encode() not in reported.sent()
    (error,) = reported.payloads("event")
    assert error["request"]["headers"]["referer"] == HIDDEN_REFERER
    # Nothing else about this request is secret, so the report stays whole.
    frames = error["exception"]["values"][-1]["stacktrace"]["frames"]
    assert frames[-1]["vars"] == {"page_size": "20"}


async def test_a_truncated_report_is_redacted_inside_its_wrappers() -> None:
    """Sentry wraps what it has truncated; the text must not hide in there."""
    reports: list[Any] = []

    async def inner(scope: Any, receive: Any, send: Any) -> None:
        processor = sentry_sdk.get_isolation_scope()._event_processors[-1]
        reports.append(
            processor(
                {
                    "request": {},
                    "breadcrumbs": AnnotatedValue(
                        {"values": [{"message": f"q={TYPED} petrov"}]}, {}
                    ),
                    "extra": {"seen": AnnotatedValue([f"/news?q={TYPED}"], {})},
                },
                {},
            )
        )

    scope = {"type": "http", "query_string": f"q={TYPED}".encode(), "headers": []}
    sentry_sdk.init(
        dsn="https://public@localhost/1",
        transport=_Capture(),
        default_integrations=False,
        auto_enabling_integrations=False,
    )
    try:
        with sentry_sdk.isolation_scope():
            await SearchTextPrivacyMiddleware(inner)(scope, AsyncMock(), AsyncMock())
    finally:
        sentry_sdk.get_client().close(timeout=0)
        sentry_sdk.get_global_scope().set_client(None)

    (report,) = reports
    assert report["request"] == {}
    assert report["breadcrumbs"].value["values"] == [{"message": "q=REDACTED"}]
    assert report["extra"]["seen"].value == ["/news?q=REDACTED"]


async def test_other_connections_pass_through_untouched() -> None:
    inner = AsyncMock()
    scope = {"type": "websocket", "query_string": f"q={TYPED}".encode()}
    receive, send = AsyncMock(), AsyncMock()

    await SearchTextPrivacyMiddleware(inner)(scope, receive, send)

    inner.assert_awaited_once_with(scope, receive, send)


def test_the_application_stack_includes_the_protection() -> None:
    app = FastAPI()
    configure_middleware(app, settings)

    assert SearchTextPrivacyMiddleware in [entry.cls for entry in app.user_middleware]


async def test_a_failed_chat_search_span_holds_no_search_text(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    exporter = InMemorySpanExporter()
    provider = TracerProvider()
    provider.add_span_processor(SimpleSpanProcessor(exporter))
    monkeypatch.setattr(chat_repository, "_tracer", provider.get_tracer("test"))
    session = AsyncMock()
    session.execute.side_effect = OperationalError(
        "SELECT chats.name FROM chats WHERE lower(chats.name) LIKE ?",
        {"name": f"%{TYPED}%"},
        Exception("connection lost"),
    )

    with pytest.raises(OperationalError):
        await chat_repository.ChatRepository(session).search_chats(
            uuid.uuid4(), TYPED, 5
        )

    (span,) = exporter.get_finished_spans()
    assert span.name == "chat_repository.search_chats"
    assert TYPED not in span.to_json()
    provider.shutdown()


async def _process(event: dict[str, Any]) -> Any:
    """Run one report of a request with search text through its processor."""
    reports: list[Any] = []

    async def inner(scope: Any, receive: Any, send: Any) -> None:
        processor = sentry_sdk.get_isolation_scope()._event_processors[-1]
        reports.append(processor(event, {}))

    scope = {"type": "http", "query_string": f"q={TYPED}".encode(), "headers": []}
    sentry_sdk.init(
        dsn="https://public@localhost/1",
        transport=_Capture(),
        default_integrations=False,
        auto_enabling_integrations=False,
    )
    try:
        with sentry_sdk.isolation_scope():
            await SearchTextPrivacyMiddleware(inner)(scope, AsyncMock(), AsyncMock())
    finally:
        sentry_sdk.get_client().close(timeout=0)
        sentry_sdk.get_global_scope().set_client(None)

    (report,) = reports
    return report


@pytest.mark.parametrize("section", ["exception", "threads"])
async def test_no_stack_of_a_report_keeps_local_variables(section: str) -> None:
    frames = [{"function": "search", "vars": {"words": TYPED}}, {"function": "other"}]

    report = await _process({section: {"values": [{"stacktrace": {"frames": frames}}]}})

    assert report[section]["values"][0]["stacktrace"]["frames"] == [
        {"function": "search"},
        {"function": "other"},
    ]


async def test_a_truncation_note_survives_the_redaction() -> None:
    note = {"len": 4000}

    report = await _process(
        {"extra": {"seen": AnnotatedValue(f"/news?q={TYPED}", note)}}
    )

    assert report["extra"]["seen"].value == "/news?q=REDACTED"
    assert report["extra"]["seen"].metadata == note


async def test_an_object_that_holds_itself_stays_whole_in_the_copy() -> None:
    held: dict[str, Any] = {"address": f"/news?q={TYPED}"}
    held["self"] = held
    listed: list[Any] = [f"/news?q={TYPED}"]
    listed.append(listed)

    report = await _process({"extra": {"map": held, "list": listed}})

    copied = report["extra"]["map"]
    assert copied["address"] == "/news?q=REDACTED"
    assert copied["self"] is copied
    assert report["extra"]["list"][1] is report["extra"]["list"]


@pytest.mark.parametrize(
    ("length", "marked"), [(64 * 1024, False), (64 * 1024 + 1, True)]
)
def test_only_text_over_the_limit_is_marked_as_cut(length, marked) -> None:
    result = search_privacy._mark_cut("kept", "x" * length)

    assert result == ("kept[TRUNCATED]" if marked else "kept")


def test_event_of_a_search_request_loses_the_searched_text() -> None:
    event = {
        "request": {"query_string": "q=ivanov"},
        "breadcrumbs": {
            "values": [{"message": "q=ivanov", "data": {"query": "search=petrov"}}]
        },
        "exception": {
            "values": [{"stacktrace": {"frames": [{"vars": {"text": "ivanov"}}]}}]
        },
    }

    result = search_privacy._event_processor("q=REDACTED")(event, {})

    assert result["request"]["query_string"] == "q=REDACTED"
    assert result["breadcrumbs"]["values"] == [
        {"message": "q=REDACTED", "data": {"query": "search=REDACTED"}}
    ]
    assert result["exception"]["values"][0]["stacktrace"]["frames"] == [{}]
    assert event["request"]["query_string"] == "q=ivanov"


def test_event_of_another_request_keeps_its_breadcrumbs() -> None:
    event = {"breadcrumbs": {"values": [{"message": "q=ivanov"}]}}

    assert search_privacy._event_processor(None)(event, {}) == event
    assert search_privacy._event_processor("q=REDACTED")({"level": "error"}, {}) == {
        "level": "error"
    }


def test_error_report_keeps_no_request_secrets() -> None:
    event = {
        "request": {
            "cookies": "a",
            "data": "b",
            "query_string": "c",
            "url": "kept",
            "headers": {"Content-Type": "text/plain", "Authorization": "secret"},
        }
    }

    result = observability._without_request_secrets(event, {})

    assert result["request"] == {
        "url": "kept",
        "headers": {"Content-Type": "text/plain"},
    }
