from __future__ import annotations

from types import SimpleNamespace

import pytest
from fastapi import status
from starlette.requests import Request
from starlette.responses import Response

from app.api import stats
from tests.conftest import call_injected


class _Handler:
    def __init__(self, results):
        self.results = list(results)
        self.queries = []

    async def handle(self, query):
        self.queries.append(query)
        return self.results.pop(0)

    async def handle_summary(self, queries):
        return tuple([await self.handle(query) for query in queries])


def _request(*, locale: str | None = None) -> Request:
    headers = [(b"accept-language", locale.encode())] if locale else []
    return Request(
        {
            "type": "http",
            "method": "GET",
            "path": "/stats",
            "query_string": b"",
            "headers": headers,
        }
    )


def _user(user_id: str = "user-1") -> SimpleNamespace:
    return SimpleNamespace(id=user_id)


def _result(payload=None, *, etag=None, not_modified=False):
    return SimpleNamespace(payload=payload or {}, etag=etag, not_modified=not_modified)


def test_set_headers_and_period_resolution(monkeypatch):
    monkeypatch.setattr(stats.settings, "stats_cache_ttl_seconds", 42)
    monkeypatch.setattr(stats, "format_etag", lambda value: f"formatted:{value}")
    response = Response()
    stats._set_stats_headers(response, locale="ru", etag="abc")
    assert {part.strip().lower() for part in response.headers["Vary"].split(",")} == {
        "accept-language",
        "cookie",
        "authorization",
    }
    assert response.headers["Content-Language"] == "ru"
    assert response.headers["Cache-Control"] == "private, max-age=0, must-revalidate"
    assert response.headers["ETag"] == "formatted:abc"

    no_etag = Response()
    stats._set_stats_headers(no_etag, locale="en")
    assert "ETag" not in no_etag.headers

    assert stats._resolve_period(None) == ("30d", 30)
    assert stats._resolve_period(" ") == ("30d", 30)
    assert stats._resolve_period("90D") == ("90d", 90)
    assert stats._resolve_period("180d") == ("180d", 180)
    assert stats._resolve_period("7d") == ("30d", 30)


@pytest.mark.asyncio
async def test_handle_stats_query_valid_invalid_and_not_modified(monkeypatch):
    monkeypatch.setattr(stats, "resolve_locale", lambda **kwargs: "ru")
    handler = _Handler(
        [_result({"value": 1}, etag="v1"), _result(etag="v2", not_modified=True)]
    )
    response = Response()

    payload = await stats._handle_stats_query(
        "grades",
        "90D",
        "old",
        _request(),
        response,
        _user(),
        handler,
    )
    assert payload == {"value": 1}
    assert response.headers["Content-Language"] == "ru"
    assert response.headers["Cache-Control"] == "private, max-age=0, must-revalidate"
    assert response.headers["ETag"] == stats.format_etag("v1")
    assert handler.queries[0].kind == "grades"
    assert handler.queries[0].period_days == 90
    assert handler.queries[0].skip_cache is False

    not_modified = await stats._handle_stats_query(
        "unknown",
        "7d",
        "etag",
        _request(),
        Response(),
        _user(),
        handler,
    )
    assert isinstance(not_modified, Response)
    assert not_modified.status_code == status.HTTP_304_NOT_MODIFIED
    assert not_modified.headers["Vary"] == response.headers["Vary"]
    assert (
        not_modified.headers["Cache-Control"] == "private, max-age=0, must-revalidate"
    )
    assert not_modified.headers["ETag"] == stats.format_etag("v2")
    assert handler.queries[1].kind == "attendance"
    assert handler.queries[1].period_days == 30


@pytest.mark.asyncio
async def test_individual_stats_routes_delegate_to_expected_kind():
    request = _request(locale="en")
    user = _user()
    for endpoint, kind in (
        (stats.attendance_summary, "attendance"),
        (stats.grade_summary, "grades"),
        (stats.participation_summary, "participation"),
    ):
        handler = _Handler([_result({"kind": kind}, etag=kind)])
        response = Response()
        result = await call_injected(
            endpoint,
            request=request,
            response=response,
            period="30d",
            if_none_match=None,
            user=user,
            provides={"GetStatsHandler": handler},
        )
        assert result == {"kind": kind}
        assert handler.queries[0].kind == kind


@pytest.mark.asyncio
async def test_stats_summary_combines_subqueries_and_handles_304(monkeypatch):
    monkeypatch.setattr(stats, "resolve_locale", lambda **kwargs: "en")
    handler = _Handler(
        [
            _result({"a": 1}, etag="a"),
            _result({"g": 2}, etag=None),
            _result({"p": 3}, etag="p"),
        ]
    )
    response = Response()
    result = await call_injected(
        stats.stats_summary,
        _request(),
        response,
        period="180d",
        if_none_match=None,
        user=_user(),
        provides={"GetStatsHandler": handler},
    )
    assert result == {
        "attendance": {"a": 1},
        "grades": {"g": 2},
        "participation": {"p": 3},
    }
    assert [query.kind for query in handler.queries] == [
        "attendance",
        "grades",
        "participation",
    ]
    assert all(query.period_days == 180 for query in handler.queries)
    combined = response.headers["ETag"]

    not_modified_handler = _Handler(
        [
            _result(etag="a"),
            _result(etag=None),
            _result(etag="p"),
        ]
    )
    not_modified = await call_injected(
        stats.stats_summary,
        _request(),
        Response(),
        period="180d",
        if_none_match=combined,
        user=_user(),
        provides={"GetStatsHandler": not_modified_handler},
    )
    assert isinstance(not_modified, Response)
    assert not_modified.status_code == status.HTTP_304_NOT_MODIFIED


def test_stats_headers_emit_canonical_vary_and_omit_empty_etag():
    response = Response(headers={"Vary": "Origin"})
    stats._set_stats_headers(response, locale="ru", etag="abc")
    assert response.headers["Vary"] == "Origin, Accept-Language, Cookie, Authorization"
    assert response.headers["Content-Language"] == "ru"
    assert response.headers["ETag"] == '"abc"'

    fresh = Response()
    stats._set_stats_headers(fresh, locale="en", etag="")
    assert fresh.headers["Vary"] == "Accept-Language, Cookie, Authorization"
    assert fresh.headers["Content-Language"] == "en"
    assert "ETag" not in fresh.headers


@pytest.mark.parametrize("not_modified", [True, False])
async def test_both_stats_answers_name_their_language_and_cache_keys(
    not_modified,
) -> None:
    class _Handler:
        async def handle(self, query):
            return SimpleNamespace(
                not_modified=not_modified, etag="tag", payload={"total": 1}
            )

    request = Request(
        {
            "type": "http",
            "method": "GET",
            "path": "/stats",
            "query_string": b"",
            "headers": [(b"accept-language", b"en")],
        }
    )
    response = Response()

    result = await stats._handle_stats_query(
        "grades",
        "30d",
        None,
        request,
        response,
        SimpleNamespace(id="user"),
        _Handler(),
    )

    answered = result if not_modified else response
    assert answered.headers["Content-Language"] == "en"
    assert answered.headers["Vary"] == "Accept-Language, Cookie, Authorization"
    assert answered.headers["ETag"] == stats.format_etag("tag")


def test_stats_routes_do_not_expose_skip_cache_query_param():
    from app.main import app

    paths = app.openapi()["paths"]
    for suffix in ("attendance", "grades", "participation", "summary"):
        params = paths[f"/api/v1/stats/{suffix}"]["get"].get("parameters", [])
        assert all(param.get("name") != "skip_cache" for param in params), suffix
