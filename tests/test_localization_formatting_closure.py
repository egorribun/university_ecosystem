"""Closure tests for localization fallback and malformed dictionary entries."""

from __future__ import annotations

from types import SimpleNamespace

import pytest
from starlette.requests import Request

from app.core.localization import core, formatting


def test_translate_tries_default_locale_after_requested_locale_misses(monkeypatch):
    monkeypatch.setattr(core, "resolve_locale", lambda **_kwargs: "xx")

    assert formatting.translate("notifications.default_title") == "Notification"


def test_translate_uses_any_non_empty_translation_as_last_fallback(monkeypatch):
    translations = dict(formatting.TRANSLATIONS)
    translations["session.closure.only_fr"] = {"fr": "Bonjour"}
    monkeypatch.setattr(formatting, "TRANSLATIONS", translations)
    monkeypatch.setattr(core, "resolve_locale", lambda **_kwargs: "xx")

    assert formatting.translate("session.closure.only_fr") == "Bonjour"


def test_the_key_may_be_passed_by_name_and_is_required():
    assert (
        formatting.translate(key="notifications.default_title", locale="en")
        == "Notification"
    )
    with pytest.raises(TypeError, match=r"^A translation key is required$"):
        formatting.translate(locale="en")


@pytest.mark.parametrize(
    "source",
    [
        {
            "request": Request(
                {"type": "http", "headers": [], "query_string": b"lang=ru"}
            )
        },
        {"locale": "ru"},
    ],
    ids=["request", "explicit"],
)
def test_the_language_comes_from_each_source(source):
    assert (
        formatting.translate("notifications.default_title", **source)
        == (formatting.TRANSLATIONS["notifications.default_title"]["ru"])
    )


def test_translate_ignores_user_locale_attributes():
    assert (
        formatting.translate(
            "notifications.default_title",
            user=SimpleNamespace(preferred_locale="ru"),
        )
        == formatting.TRANSLATIONS["notifications.default_title"]["en"]
    )


def test_an_unknown_key_answers_with_the_default_or_itself(monkeypatch):
    translations = dict(formatting.TRANSLATIONS)
    translations["session.closure.blank"] = {"en": "", "ru": ""}
    monkeypatch.setattr(formatting, "TRANSLATIONS", translations)

    assert formatting.translate("session.closure.unknown") == "session.closure.unknown"
    assert formatting.translate("session.closure.unknown", default="Other") == "Other"
    assert formatting.translate("session.closure.blank") == "session.closure.blank"
    # Without values to insert the text is returned exactly as written.
    assert formatting.translate("session.closure.unknown", default="{0}") == "{0}"
    assert (
        formatting.translate("session.closure.unknown", default="{who}", who="you")
        == "you"
    )
