"""Behavioural tests for keeping search text out of spans and error reports."""

from __future__ import annotations

import logging
from collections.abc import Iterator
from typing import TYPE_CHECKING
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
from sentry_sdk.envelope import Envelope
from sentry_sdk.integrations.fastapi import FastApiIntegration
from sentry_sdk.integrations.logging import LoggingIntegration
from sentry_sdk.integrations.starlette import StarletteIntegration
from sentry_sdk.transport import Transport

if TYPE_CHECKING:
    from sentry_sdk._types import Event, Hint

from app.core.middleware.search_privacy import (
    SEARCH_TEXT_PARAMETERS,
    SearchTextPrivacyMiddleware,
    redact_query,
)

SAMPLE_TEXT = "zznorthwind"


class _MemoryTransport(Transport):
    def __init__(self) -> None:
        super().__init__({})
        self.envelopes: list[Envelope] = []

    def capture_envelope(self, envelope: Envelope) -> None:
        self.envelopes.append(envelope)

    def payloads(self, kind: str) -> list[dict[str, object]]:
        items: list[dict[str, object]] = []
        for envelope in self.envelopes:
            for item in envelope.items:
                if item.headers.get("type") == kind:
                    payload = item.payload.json
                    if isinstance(payload, dict):
                        items.append(payload)
        return items

    def serialized(self) -> bytes:
        return b"".join(envelope.serialize() for envelope in self.envelopes)


class _NewUrlAttributesMiddleware:
    def __init__(self, app: object) -> None:
        self._app = app

    async def __call__(
        self,
        scope: dict[str, object],
        receive: object,
        send: object,
    ) -> None:
        span = trace.get_current_span()
        raw_query = scope.get("query_string", b"")
        query = raw_query.decode("latin-1") if isinstance(raw_query, bytes) else ""
        path = scope.get("path", "")
        span.set_attribute("url.query", query)
        span.set_attribute("url.full", f"http://testserver{path}?{query}")
        await self._app.__call__(scope, receive, send)


@pytest.fixture
def span_exporter() -> Iterator[tuple[InMemorySpanExporter, TracerProvider]]:
    exporter = InMemorySpanExporter()
    provider = TracerProvider()
    provider.add_span_processor(SimpleSpanProcessor(exporter))
    try:
        yield exporter, provider
    finally:
        provider.shutdown()


def _server_attrs(spans: tuple[ReadableSpan, ...]) -> dict[str, object]:
    for span in spans:
        if span.kind == trace.SpanKind.SERVER:
            return dict(span.attributes or {})
    raise AssertionError("server span missing")


async def _send_get(
    app: FastAPI,
    path: str,
    *,
    referer: str | None = None,
) -> None:
    headers = {"referer": referer} if referer is not None else {}
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app, raise_app_exceptions=False),
        base_url="http://testserver",
    ) as client:
        await client.get(path, headers=headers)


def test_redact_query_preserves_values_containing_equals_and_non_search_keys() -> None:
    assert redact_query("q=alpha=beta&limit=5") == "q=REDACTED&limit=5"
    assert redact_query("faq=alpha&page=2&q") == "faq=alpha&page=2&q"
    assert redact_query("redirect=%2Fnews%3Fq%3Dhidden%26page%3D2") == (
        "redirect=%2Fnews%3Fq%3DREDACTED%26page%3D2"
    )
    for key in SEARCH_TEXT_PARAMETERS:
        assert redact_query(f"{key}={SAMPLE_TEXT}&ok=1") == f"{key}=REDACTED&ok=1"
        assert redact_query(f"{key.upper()}={SAMPLE_TEXT}") == f"{key.upper()}=REDACTED"


@pytest.mark.asyncio
async def test_span_redaction_uses_first_question_mark_and_rewrites_url_attrs(
    span_exporter: tuple[InMemorySpanExporter, TracerProvider],
) -> None:
    exporter, provider = span_exporter
    app = FastAPI()

    @app.get("/api/v1/search")
    async def search(q: str) -> dict[str, str]:
        return {"status": "ok"}

    app.add_middleware(SearchTextPrivacyMiddleware)
    app.add_middleware(_NewUrlAttributesMiddleware)
    FastAPIInstrumentor.instrument_app(app, tracer_provider=provider)
    try:
        await _send_get(
            app,
            f"/api/v1/search?q={SAMPLE_TEXT}&next=/news?page=2",
        )
    finally:
        FastAPIInstrumentor.uninstrument_app(app)

    spans = exporter.get_finished_spans()
    attrs = _server_attrs(spans)
    assert attrs["http.url"] == (
        "http://testserver/api/v1/search?q=REDACTED&next=/news?page=2"
    )
    assert attrs["url.full"] == (
        "http://testserver/api/v1/search?q=REDACTED&next=/news?page=2"
    )
    assert attrs["url.query"] == "q=REDACTED&next=/news?page=2"
    assert SAMPLE_TEXT not in "".join(span.to_json() for span in spans)


@pytest.mark.asyncio
async def test_query_only_error_report_redacts_query_breadcrumbs_and_locals(
    span_exporter: tuple[InMemorySpanExporter, TracerProvider],
) -> None:
    exporter, provider = span_exporter
    transport = _MemoryTransport()
    app = FastAPI()

    @app.get("/api/v1/search")
    async def search(q: str) -> None:
        local_marker = f"value-{q}"
        sentry_sdk.add_breadcrumb(
            message=f"lookup /api/v1/search?q={q}",
            data={"url": f"/api/v1/search?q={q}&limit=4", "size": len(local_marker)},
        )
        raise RuntimeError("search failed")

    app.add_middleware(SearchTextPrivacyMiddleware)
    FastAPIInstrumentor.instrument_app(app, tracer_provider=provider)
    sentry_sdk.init(
        dsn="https://public@localhost/1",
        transport=transport,
        traces_sample_rate=1.0,
        send_default_pii=False,
        default_integrations=False,
        auto_enabling_integrations=False,
        integrations=[StarletteIntegration(), FastApiIntegration()],
    )
    try:
        await _send_get(app, f"/api/v1/search?q={SAMPLE_TEXT}&limit=4")
    finally:
        FastAPIInstrumentor.uninstrument_app(app)
        sentry_sdk.get_client().close(timeout=0)
        sentry_sdk.get_global_scope().set_client(None)

    attrs = _server_attrs(exporter.get_finished_spans())
    assert attrs["http.url"] == "http://testserver/api/v1/search?q=REDACTED&limit=4"
    assert SAMPLE_TEXT.encode() not in transport.serialized()
    (error,) = transport.payloads("event")
    request = error["request"]
    assert isinstance(request, dict)
    assert request["query_string"] == "q=REDACTED&limit=4"
    breadcrumbs = error["breadcrumbs"]
    assert isinstance(breadcrumbs, dict)
    values = breadcrumbs["values"]
    assert isinstance(values, list)
    assert values[0]["message"] == "lookup /api/v1/search?q=REDACTED"
    exception = error["exception"]
    assert isinstance(exception, dict)
    frames = exception["values"][-1]["stacktrace"]["frames"]
    assert all("vars" not in frame for frame in frames)


@pytest.mark.asyncio
async def test_referer_only_error_report_keeps_span_query_and_frame_locals(
    span_exporter: tuple[InMemorySpanExporter, TracerProvider],
) -> None:
    exporter, provider = span_exporter
    transport = _MemoryTransport()
    app = FastAPI()

    @app.get("/api/v1/users/me")
    async def profile() -> None:
        page_size = 25
        raise RuntimeError(f"profile error {page_size}")

    app.add_middleware(SearchTextPrivacyMiddleware)
    FastAPIInstrumentor.instrument_app(app, tracer_provider=provider)
    sentry_sdk.init(
        dsn="https://public@localhost/1",
        transport=transport,
        send_default_pii=False,
        default_integrations=False,
        auto_enabling_integrations=False,
        integrations=[StarletteIntegration(), FastApiIntegration()],
    )
    try:
        await _send_get(
            app,
            "/api/v1/users/me?page=2",
            referer=f"http://testserver/news?q={SAMPLE_TEXT}&tab=1",
        )
    finally:
        FastAPIInstrumentor.uninstrument_app(app)
        sentry_sdk.get_client().close(timeout=0)
        sentry_sdk.get_global_scope().set_client(None)

    attrs = _server_attrs(exporter.get_finished_spans())
    assert attrs["http.url"] == "http://testserver/api/v1/users/me?page=2"
    assert SAMPLE_TEXT.encode() not in transport.serialized()
    (error,) = transport.payloads("event")
    request = error["request"]
    assert isinstance(request, dict)
    assert request["query_string"] == "page=2"
    assert request["headers"]["referer"] == ("http://testserver/news?q=REDACTED&tab=1")
    exception = error["exception"]
    assert isinstance(exception, dict)
    frames = exception["values"][-1]["stacktrace"]["frames"]
    assert frames[-1]["vars"] == {"page_size": "25"}


@pytest.mark.asyncio
async def test_clean_request_keeps_span_and_error_report_unchanged(
    span_exporter: tuple[InMemorySpanExporter, TracerProvider],
) -> None:
    exporter, provider = span_exporter
    transport = _MemoryTransport()
    app = FastAPI()

    @app.get("/api/v1/news")
    async def news() -> None:
        item_count = 7
        raise RuntimeError(f"news error {item_count}")

    app.add_middleware(SearchTextPrivacyMiddleware)
    FastAPIInstrumentor.instrument_app(app, tracer_provider=provider)
    sentry_sdk.init(
        dsn="https://public@localhost/1",
        transport=transport,
        send_default_pii=False,
        default_integrations=False,
        auto_enabling_integrations=False,
        integrations=[StarletteIntegration(), FastApiIntegration()],
    )
    try:
        await _send_get(
            app,
            "/api/v1/news?page=3",
            referer="http://testserver/home?tab=2",
        )
    finally:
        FastAPIInstrumentor.uninstrument_app(app)
        sentry_sdk.get_client().close(timeout=0)
        sentry_sdk.get_global_scope().set_client(None)

    attrs = _server_attrs(exporter.get_finished_spans())
    assert attrs["http.url"] == "http://testserver/api/v1/news?page=3"
    (error,) = transport.payloads("event")
    request = error["request"]
    assert isinstance(request, dict)
    assert request["query_string"] == "page=3"
    assert request["headers"]["referer"] == "http://testserver/home?tab=2"
    exception = error["exception"]
    assert isinstance(exception, dict)
    frames = exception["values"][-1]["stacktrace"]["frames"]
    assert frames[-1]["vars"] == {"item_count": "7"}


@pytest.mark.asyncio
async def test_cyclic_list_and_dict_in_logged_extra_stay_cyclic_and_unmutated() -> None:
    seen_events: list[Event] = []
    address = f"/news?q={SAMPLE_TEXT}"
    cyclic_list: list[object] = [address]
    cyclic_list.append(cyclic_list)
    cyclic_dict: dict[str, object] = {"url": address}
    cyclic_dict["self"] = cyclic_dict

    def capture_event(event: Event, _hint: Hint) -> Event:
        seen_events.append(event)
        return event

    app = FastAPI()

    @app.get("/api/v1/search")
    async def search(q: str) -> dict[str, str]:
        sentry_sdk.get_isolation_scope().add_event_processor(capture_event)
        logging.getLogger("tests.search_privacy").error(
            "search diagnostic",
            extra={"items": cyclic_list, "mapping": cyclic_dict},
        )
        return {"status": "ok"}

    app.add_middleware(SearchTextPrivacyMiddleware)
    sentry_sdk.init(
        dsn="https://public@localhost/1",
        transport=_MemoryTransport(),
        default_integrations=False,
        auto_enabling_integrations=False,
        integrations=[
            StarletteIntegration(),
            FastApiIntegration(),
            LoggingIntegration(),
        ],
    )
    try:
        await _send_get(app, f"/api/v1/search?q={SAMPLE_TEXT}")
    finally:
        sentry_sdk.get_client().close(timeout=0)
        sentry_sdk.get_global_scope().set_client(None)

    assert len(seen_events) == 1
    extra = seen_events[0]["extra"]
    assert isinstance(extra, dict)
    copied_list = extra["items"]
    assert isinstance(copied_list, list)
    assert copied_list[0] == "/news?q=REDACTED"
    assert copied_list[1] is copied_list
    copied_dict = extra["mapping"]
    assert isinstance(copied_dict, dict)
    assert copied_dict["url"] == "/news?q=REDACTED"
    assert copied_dict["self"] is copied_dict
    assert cyclic_list[0] == address
    assert cyclic_list[1] is cyclic_list
    assert cyclic_dict["url"] == address
    assert cyclic_dict["self"] is cyclic_dict


@pytest.mark.asyncio
async def test_http_scope_without_query_string_and_websocket_scope_forward_intact() -> (
    None
):
    inner = AsyncMock()
    middleware = SearchTextPrivacyMiddleware(inner)
    receive = AsyncMock()
    send = AsyncMock()

    http_scope: dict[str, object] = {"type": "http", "headers": []}
    await middleware(http_scope, receive, send)
    ws_scope: dict[str, object] = {
        "type": "websocket",
        "query_string": f"q={SAMPLE_TEXT}".encode(),
        "headers": [],
    }
    await middleware(ws_scope, receive, send)

    assert inner.await_count == 2
    first_call, second_call = inner.await_args_list
    assert first_call.args == (http_scope, receive, send)
    assert second_call.args == (ws_scope, receive, send)
