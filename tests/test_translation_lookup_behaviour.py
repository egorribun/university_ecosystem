"""Behavioural tests for locale normalization and request resolution."""

from __future__ import annotations

from types import SimpleNamespace

import pytest
from starlette.datastructures import Headers
from starlette.requests import Request

from app.core.localization.core import (
    localized_text,
    normalize_locale,
    resolve_locale,
)


def _request(
    *,
    query: str = "",
    headers: list[tuple[bytes, bytes]] | None = None,
) -> Request:
    scope = {
        "type": "http",
        "method": "GET",
        "path": "/",
        "query_string": query.encode("utf-8"),
        "headers": headers or [],
        "scheme": "http",
        "server": ("testserver", 80),
    }

    async def _receive() -> dict[str, object]:
        return {"type": "http.request", "body": b"", "more_body": False}

    return Request(scope, receive=_receive)


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        (None, "en"),
        ("", "en"),
        ("   ", "en"),
        ("fr", "en"),
        ("ru", "ru"),
        ("  RU  ", "ru"),
        ("ru-RU", "ru"),
        ("ru_RU", "ru"),
        ("en-US", "en"),
        ("ru-Cyrl-RU", "ru"),
        ("en_GB_posix", "en"),
    ],
)
def test_normalize_locale_handles_tags_separators_and_fallback(
    raw: str | None, expected: str
) -> None:
    assert normalize_locale(raw) == expected


def test_localized_text_selects_preferred_or_non_blank_fallback() -> None:
    assert localized_text("en", en="Hello", ru="Привет") == "Hello"
    assert localized_text("ru", en="Hello", ru="Привет") == "Привет"
    assert localized_text("ru", en="Hello", ru="   ") == "Hello"
    assert localized_text("en", en="   ", ru="Привет") == "Привет"
    assert localized_text("en", en=" ", ru=None) is None
    assert localized_text("fr", en="Hello", ru="Привет") == "Hello"


def test_resolve_locale_prefers_explicit_locale_over_all_other_sources() -> None:
    request = _request(
        query="lang=en",
        headers=[(b"accept-language", b"en")],
    )
    user = SimpleNamespace(preferred_locale="en")

    assert resolve_locale("ru-RU", request=request, user=user, default="en") == "ru"


@pytest.mark.parametrize("param", ["lang", "locale", "language"])
def test_resolve_locale_reads_supported_query_params_before_user_and_headers(
    param: str,
) -> None:
    request = _request(
        query=f"{param}=ru-RU",
        headers=[(b"accept-language", b"en")],
    )
    user = SimpleNamespace(preferred_locale="en")

    assert resolve_locale(request=request, user=user, default="en") == "ru"


def test_resolve_locale_falls_through_invalid_query_param_and_missing_query_params() -> (
    None
):
    request_with_unknown = _request(
        query="lang=de",
        headers=[(b"accept-language", b"en")],
    )
    user = SimpleNamespace(preferred_language="ru")
    assert resolve_locale(request=request_with_unknown, user=user) == "ru"

    adapter = SimpleNamespace(headers=Headers({"Accept-Language": "ru"}))
    assert resolve_locale(request=adapter, default="en") == "ru"


def test_resolve_locale_respects_user_attribute_precedence() -> None:
    assert (
        resolve_locale(
            user=SimpleNamespace(
                preferred_locale="ru",
                preferred_language="en",
                locale="en",
                language="en",
            )
        )
        == "ru"
    )
    assert (
        resolve_locale(
            user=SimpleNamespace(
                preferred_locale="de",
                preferred_language="ru",
                locale="en",
                language="en",
            )
        )
        == "ru"
    )
    assert (
        resolve_locale(
            user=SimpleNamespace(
                preferred_locale=None,
                preferred_language=None,
                locale="ru",
                language="en",
            )
        )
        == "ru"
    )
    assert resolve_locale(user=SimpleNamespace(language="ru")) == "ru"


def test_resolve_locale_accept_language_parsing_boundaries() -> None:
    assert (
        resolve_locale(
            request=_request(headers=[(b"accept-language", b", ru;q=0.9")]),
            default="en",
        )
        == "ru"
    )
    assert (
        resolve_locale(
            request=_request(headers=[(b"accept-language", b"ru;q=0.9;level=1")]),
            default="en",
        )
        == "ru"
    )
    assert (
        resolve_locale(
            request=_request(headers=[(b"accept-language", b"ru;foo=1;q=0.0")]),
            default="en",
        )
        == "en"
    )
    assert (
        resolve_locale(
            request=_request(
                headers=[(b"accept-language", b"ru;foo=1;q=0.2, en;q=0.8")]
            ),
            default="ru",
        )
        == "en"
    )
    assert (
        resolve_locale(
            request=_request(headers=[(b"accept-language", b"ru")]),
            default="en",
        )
        == "ru"
    )
    assert (
        resolve_locale(
            request=_request(headers=[(b"accept-language", b"ru;q=1.0")]),
            default="en",
        )
        == "ru"
    )
    assert (
        resolve_locale(
            request=_request(headers=[(b"accept-language", b"ru;q=1")]),
            default="en",
        )
        == "ru"
    )
    assert (
        resolve_locale(
            request=_request(headers=[(b"accept-language", b"ru;q=0")]),
            default="en",
        )
        == "en"
    )
    assert (
        resolve_locale(
            request=_request(headers=[(b"accept-language", b"ru;q=1.5")]),
            default="en",
        )
        == "en"
    )
    assert (
        resolve_locale(
            request=_request(headers=[(b"accept-language", b"ru;q=invalid")]),
            default="en",
        )
        == "en"
    )


def test_resolve_locale_preserves_header_order_when_quality_ties() -> None:
    en_first = _request(headers=[(b"accept-language", b"en;q=0.8, ru;q=0.8")])
    assert resolve_locale(request=en_first, default="ru") == "en"

    ru_first = _request(headers=[(b"accept-language", b"ru;q=0.8, en;q=0.8")])
    assert resolve_locale(request=ru_first, default="en") == "ru"


def test_resolve_locale_uses_default_when_no_source_matches() -> None:
    empty_request = _request(headers=[(b"accept-language", b"fr, de;q=0.5")])
    assert resolve_locale(request=empty_request, default="ru") == "ru"
    assert resolve_locale(request=empty_request, default="fr") == "en"
    assert resolve_locale(default="ru-RU") == "ru"
