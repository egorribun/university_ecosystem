"""Observable payload, TTL, redaction, and topic-header behavior for web push."""

from __future__ import annotations

import re
from base64 import urlsafe_b64encode
from hashlib import sha256

import pytest

import app.services.webpush as webpush


class TestPrepareActions:
    def test_skips_non_dict_entries_and_keeps_subsequent_valid_actions(self) -> None:
        actions, action_urls = webpush._prepare_actions(
            [
                "not-an-action",
                42,
                {"action": "open", "title": "Open", "url": " /open "},
            ]
        )

        assert actions == [{"action": "open", "title": "Open"}]
        assert action_urls == {"open": "/open"}

    def test_skips_incomplete_action_entries_and_keeps_subsequent_valid_actions(
        self,
    ) -> None:
        actions, action_urls = webpush._prepare_actions(
            [
                {"action": "missing-title"},
                {"title": "Missing action"},
                {"action": "   ", "title": "Blank action"},
                {"action": "blank-title", "title": "   "},
                {"action": "reply", "title": "Reply", "icon": " /i.png ", "url": "/r"},
            ]
        )

        assert actions == [{"action": "reply", "title": "Reply", "icon": "/i.png"}]
        assert action_urls == {"reply": "/r"}


class TestNormalizePayload:
    def test_meta_values_take_precedence_over_top_level_values(self) -> None:
        _payload, meta = webpush._normalize_payload(
            {
                "title": "Notice",
                "_meta": {"ttl": 120, "urgency": "low", "topic": "from-meta"},
                "ttl": 600,
                "urgency": "high",
                "topic": "from-top-level",
            }
        )

        assert meta == {"ttl": 120, "urgency": "low", "topic": "from-meta"}

    def test_meta_none_falls_back_to_top_level_and_omits_double_none(self) -> None:
        _payload, meta = webpush._normalize_payload(
            {
                "title": "Notice",
                "_meta": {"ttl": None, "urgency": None, "topic": None},
                "ttl": "300",
                "urgency": None,
                "topic": "top-topic",
            }
        )

        assert meta == {"ttl": 300, "topic": "top-topic"}

    def test_top_level_invalid_vibrate_is_not_copied_into_options(self) -> None:
        payload, _meta = webpush._normalize_payload(
            {"title": "Notice", "vibrate": ["loud"]}
        )

        assert "vibrate" not in payload["options"]

    @pytest.mark.parametrize(
        ("raw_body", "expected_body"),
        [
            (123, "123"),
            (False, ""),
            (None, ""),
            ("", ""),
        ],
    )
    def test_top_level_body_is_normalized_to_string_or_empty(
        self, raw_body: object, expected_body: str
    ) -> None:
        payload, _meta = webpush._normalize_payload(
            {"title": "Notice", "body": raw_body}
        )

        assert payload["options"]["body"] == expected_body
        assert isinstance(payload["options"]["body"], str)

    def test_missing_top_level_body_defaults_to_empty_string(self) -> None:
        payload, _meta = webpush._normalize_payload({"title": "Notice"})

        assert payload["options"]["body"] == ""

    @pytest.mark.parametrize(
        ("none_key", "kept_key", "kept_value"),
        [
            ("icon", "tag", "kept-tag"),
            ("tag", "icon", "kept.png"),
        ],
    )
    def test_none_top_level_option_does_not_drop_sibling_options(
        self, none_key: str, kept_key: str, kept_value: str
    ) -> None:
        raw: dict[str, object] = {
            "title": "Notice",
            none_key: None,
            kept_key: kept_value,
        }
        payload, _meta = webpush._normalize_payload(raw)

        assert none_key not in payload["options"]
        assert payload["options"][kept_key] == kept_value

    def test_options_meta_skips_existing_meta_key_and_extracts_later_keys(self) -> None:
        payload, meta = webpush._normalize_payload(
            {
                "_meta": {"urgency": "low"},
                "options": {
                    "body": "Body",
                    "urgency": "high",
                    "ttl": "240",
                    "topic": "updates",
                },
            }
        )

        assert meta == {"urgency": "low", "ttl": 240, "topic": "updates"}
        assert "urgency" not in payload["options"]
        assert "ttl" not in payload["options"]
        assert "topic" not in payload["options"]

    def test_options_invalid_ttl_does_not_prevent_extracting_later_meta_keys(
        self,
    ) -> None:
        payload, meta = webpush._normalize_payload(
            {
                "options": {
                    "body": "Body",
                    "ttl": "not-a-number",
                    "urgency": "high",
                    "topic": "alerts",
                }
            }
        )

        assert meta == {"urgency": "high", "topic": "alerts"}
        assert "ttl" not in payload["options"]
        assert "urgency" not in payload["options"]
        assert "topic" not in payload["options"]

    def test_options_meta_with_none_value_is_ignored_and_later_meta_extracted(
        self,
    ) -> None:
        payload, meta = webpush._normalize_payload(
            {
                "options": {
                    "body": "Body",
                    "topic": None,
                    "urgency": "normal",
                }
            }
        )

        assert meta == {"urgency": "normal"}
        assert "topic" not in payload["options"]

    def test_options_invalid_vibrate_and_timestamp_are_removed(self) -> None:
        payload, _meta = webpush._normalize_payload(
            {
                "options": {
                    "body": "Body",
                    "vibrate": ["invalid"],
                    "timestamp": "invalid",
                    "tag": "kept",
                }
            }
        )

        assert "vibrate" not in payload["options"]
        assert "timestamp" not in payload["options"]
        assert payload["options"]["tag"] == "kept"

    @pytest.mark.parametrize(
        ("raw_body", "expected_body"),
        [
            (456, "456"),
            ("", ""),
            (False, ""),
            (0, ""),
        ],
    )
    def test_options_body_is_normalized_to_string_or_empty(
        self, raw_body: object, expected_body: str
    ) -> None:
        payload, _meta = webpush._normalize_payload({"options": {"body": raw_body}})

        assert payload["options"]["body"] == expected_body
        assert isinstance(payload["options"]["body"], str)

    @pytest.mark.parametrize(
        ("raw_flag", "expected"),
        [
            (1, True),
            (0, False),
            ("yes", True),
            ("", False),
        ],
    )
    def test_options_boolean_flags_are_coerced_to_bool(
        self, raw_flag: object, expected: bool
    ) -> None:
        payload, _meta = webpush._normalize_payload(
            {
                "options": {
                    "body": "Body",
                    "renotify": raw_flag,
                    "requireInteraction": raw_flag,
                    "silent": raw_flag,
                }
            }
        )

        assert payload["options"]["renotify"] is expected
        assert payload["options"]["requireInteraction"] is expected
        assert payload["options"]["silent"] is expected

    def test_unknown_option_key_does_not_drop_subsequent_valid_options(self) -> None:
        payload, _meta = webpush._normalize_payload(
            {
                "options": {
                    "unknown_first": "drop-me",
                    "tag": "keep-me",
                    "body": "Keep body",
                }
            }
        )

        assert "unknown_first" not in payload["options"]
        assert payload["options"]["tag"] == "keep-me"
        assert payload["options"]["body"] == "Keep body"

    @pytest.mark.parametrize(
        "string_key",
        ["badge", "icon", "image", "tag", "dir", "lang"],
    )
    def test_string_option_fields_convert_non_string_values(
        self, string_key: str
    ) -> None:
        payload, _meta = webpush._normalize_payload(
            {"options": {"body": "Body", string_key: 42}}
        )

        assert payload["options"][string_key] == "42"
        assert isinstance(payload["options"][string_key], str)

    def test_none_type_is_omitted_from_data(self) -> None:
        payload, _meta = webpush._normalize_payload({"title": "Notice", "type": None})

        assert "type" not in payload["data"]

    @pytest.mark.parametrize("raw_topic", [123, "", None])
    def test_non_string_or_empty_topic_is_omitted_from_data(
        self, raw_topic: object
    ) -> None:
        payload, _meta = webpush._normalize_payload(
            {"title": "Notice", "_meta": {"topic": raw_topic}}
        )

        assert "topic" not in payload["data"]

    @pytest.mark.parametrize("raw_title", [None, ""])
    def test_missing_or_empty_title_uses_requested_locale_default(
        self, raw_title: str | None
    ) -> None:
        ru_raw: dict[str, object] = {"body": "Body"}
        en_raw: dict[str, object] = {"body": "Body"}
        if raw_title is not None:
            ru_raw["title"] = raw_title
            en_raw["title"] = raw_title

        ru_payload, _ = webpush._normalize_payload(ru_raw, locale="ru")
        en_payload, _ = webpush._normalize_payload(en_raw, locale="en")

        assert ru_payload["title"] == "Уведомление"
        assert en_payload["title"] == "Notification"
        assert ru_payload["title"] != en_payload["title"]

    def test_explicit_none_title_uses_russian_default_title(self) -> None:
        payload, _ = webpush._normalize_payload(
            {"title": None, "body": "Body"}, locale="ru"
        )

        assert payload["title"] == "Уведомление"


class TestResolveTtl:
    def test_positive_one_second_ttl_is_preserved(self) -> None:
        assert webpush._resolve_ttl({"ttl": 1, "urgency": "low"}) == 1
        assert webpush._resolve_ttl({"ttl": "1", "urgency": "low"}) == 1

    @pytest.mark.parametrize("invalid_ttl", [0, -1, "invalid"])
    def test_non_positive_or_invalid_ttl_falls_back_to_urgency_or_default(
        self, invalid_ttl: object
    ) -> None:
        assert webpush._resolve_ttl({"ttl": invalid_ttl}) == 3600
        assert webpush._resolve_ttl({"ttl": invalid_ttl, "urgency": "high"}) == 300

    @pytest.mark.parametrize("urgency", [None, "", "   ", "unknown"])
    def test_missing_or_unknown_urgency_uses_default_ttl(
        self, urgency: str | None
    ) -> None:
        assert webpush._resolve_ttl({"urgency": urgency}) == 3600


class TestTopicHeaderEncoding:
    def test_lone_surrogate_topic_encodes_surrogate_bytes_with_prefix(self) -> None:
        lone_surrogate = chr(0xD800)
        expected = (
            "_"
            + urlsafe_b64encode(sha256(b"\xed\xa0\x80").digest()).decode("ascii")[:31]
        )

        header = webpush._webpush_topic_header(lone_surrogate)

        assert header == expected
        assert re.fullmatch(r"[A-Za-z0-9_-]{1,32}", header)
