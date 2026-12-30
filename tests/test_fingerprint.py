"""Unit tests for session fingerprinting module."""

import uuid
from datetime import UTC, datetime, timedelta
from unittest.mock import MagicMock

import pytest
from fastapi import Request

from app.auth import fingerprint as fingerprint_module
from app.auth.fingerprint import (
    SessionFingerprint,
    SuspiciousActivityDetector,
    SuspiciousActivityEvent,
    _compute_fingerprint_hash,
    _get_client_ip,
    extract_fingerprint,
    get_suspicious_activity_detector,
)
from tests.helpers.log_events import captured_log_events


class TestSessionFingerprint:
    """Tests for SessionFingerprint dataclass."""

    def test_matches_identical(self):
        fp1 = SessionFingerprint(
            user_agent="Chrome/120",
            accept_language="en-US",
            ip_address="192.168.1.1",
            fingerprint_hash="abc123",
        )
        fp2 = SessionFingerprint(
            user_agent="Chrome/120",
            accept_language="en-US",
            ip_address="192.168.1.1",
            fingerprint_hash="abc123",
        )
        assert fp1.matches(fp2)

    def test_matches_different_hash(self):
        fp1 = SessionFingerprint(
            user_agent="Chrome/120",
            accept_language="en-US",
            ip_address="192.168.1.1",
            fingerprint_hash="abc123",
        )
        fp2 = SessionFingerprint(
            user_agent="Firefox/119",
            accept_language="en-US",
            ip_address="192.168.1.1",
            fingerprint_hash="def456",
        )
        assert not fp1.matches(fp2)

    def test_partially_matches_all_same(self):
        fp1 = SessionFingerprint(
            user_agent="Chrome/120",
            accept_language="en-US",
            ip_address="192.168.1.1",
            fingerprint_hash="abc123",
        )
        fp2 = SessionFingerprint(
            user_agent="Chrome/120",
            accept_language="en-US",
            ip_address="192.168.1.1",
            fingerprint_hash="abc123",
        )
        is_suspicious, mismatches = fp1.partially_matches(fp2)
        assert not is_suspicious
        assert mismatches == []

    def test_partially_matches_user_agent_change_is_suspicious(self):
        fp1 = SessionFingerprint(
            user_agent="Chrome/120",
            accept_language="en-US",
            ip_address="192.168.1.1",
            fingerprint_hash="abc123",
        )
        fp2 = SessionFingerprint(
            user_agent="Firefox/119",
            accept_language="en-US",
            ip_address="192.168.1.1",
            fingerprint_hash="def456",
        )
        is_suspicious, mismatches = fp1.partially_matches(fp2)
        assert is_suspicious
        assert "user_agent" in mismatches

    def test_partially_matches_ip_change_not_suspicious(self):
        fp1 = SessionFingerprint(
            user_agent="Chrome/120",
            accept_language="en-US",
            ip_address="192.168.1.1",
            fingerprint_hash="abc123",
        )
        fp2 = SessionFingerprint(
            user_agent="Chrome/120",
            accept_language="en-US",
            ip_address="10.0.0.1",
            fingerprint_hash="abc123",
        )
        is_suspicious, mismatches = fp1.partially_matches(fp2)
        assert not is_suspicious
        assert "ip_address" in mismatches

    def test_to_dict(self):
        fp = SessionFingerprint(
            user_agent="Chrome/120",
            accept_language="en-US",
            ip_address="192.168.1.1",
            fingerprint_hash="abc123",
        )
        result = fp.to_dict()
        assert result["user_agent"] == "Chrome/120"
        assert result["accept_language"] == "en-US"
        assert result["ip_address"] == "192.168.1.1"
        assert result["fingerprint_hash"] == "abc123"


class TestGetClientIp:
    """Tests for _get_client_ip function."""

    def test_x_forwarded_for_is_ignored(self):
        """X-Forwarded-For must NOT be read directly.

        ProxyHeadersMiddleware rewrites request.client.host before
        _get_client_ip runs.  Reading XFF here would allow spoofing.
        """
        request = MagicMock()
        request.headers.get.side_effect = lambda key, default="": {
            "x-forwarded-for": "attacker-injected, 5.6.7.8",
        }.get(key, default)
        request.client.host = "10.0.0.1"  # Real IP set by ProxyHeadersMiddleware

        result = _get_client_ip(request)
        # Must return the value from client.host, NOT from the XFF header.
        assert result == "10.0.0.1"

    def test_x_real_ip_is_ignored(self):
        """X-Real-IP must NOT be read directly for the same reason as XFF.

        After ProxyHeadersMiddleware runs, client.host already holds the
        correct client IP.  Trusting X-Real-IP here allows spoofing.
        """
        request = MagicMock()
        request.headers.get.side_effect = lambda key, default="": {
            "x-real-ip": "attacker-injected",
        }.get(key, default)
        request.client.host = "10.0.0.2"

        result = _get_client_ip(request)
        assert result == "10.0.0.2"

    def test_direct_connection(self):
        request = MagicMock()
        request.headers.get.return_value = None
        request.client.host = "127.0.0.1"

        result = _get_client_ip(request)
        assert result == "127.0.0.1"

    def test_no_client(self):
        request = MagicMock()
        request.headers.get.return_value = None
        request.client = None

        result = _get_client_ip(request)
        assert result == "unknown"


class TestComputeFingerprintHash:
    """Tests for _compute_fingerprint_hash function."""

    def test_consistent_hash(self):
        hash1 = _compute_fingerprint_hash("Chrome", "en-US")
        hash2 = _compute_fingerprint_hash("Chrome", "en-US")
        assert hash1 == hash2

    def test_different_user_agent_different_hash(self):
        hash1 = _compute_fingerprint_hash("Chrome", "en-US")
        hash2 = _compute_fingerprint_hash("Firefox", "en-US")
        assert hash1 != hash2

    def test_ip_not_included_in_hash(self):
        req1 = Request(
            {
                "type": "http",
                "headers": [
                    (b"user-agent", b"Chrome"),
                    (b"accept-language", b"en-US"),
                ],
                "client": ("1.2.3.4", 1234),
            }
        )
        req2 = Request(
            {
                "type": "http",
                "headers": [
                    (b"user-agent", b"Chrome"),
                    (b"accept-language", b"en-US"),
                ],
                "client": ("5.6.7.8", 1234),
            }
        )
        hash1 = extract_fingerprint(req1).fingerprint_hash
        hash2 = extract_fingerprint(req2).fingerprint_hash
        assert hash1 == hash2  # IP should not affect hash

    def test_hash_is_32_chars(self):
        result = _compute_fingerprint_hash("Chrome", "en-US")
        assert len(result) == 32


class TestExtractFingerprint:
    """Tests for extract_fingerprint function."""

    def test_extracts_from_request(self):
        request = MagicMock()
        request.headers.get.side_effect = lambda key, default="": {
            "user-agent": "Mozilla/5.0 Chrome/120",
            "accept-language": "en-US,en;q=0.9",
        }.get(key, default)
        request.client.host = "192.168.1.1"

        fp = extract_fingerprint(request)

        assert fp.user_agent == "Mozilla/5.0 Chrome/120"
        assert fp.accept_language == "en"
        assert fp.ip_address == "192.168.1.1"
        assert len(fp.fingerprint_hash) == 32

    def test_normalizes_browser_language_variant(self):
        request = MagicMock()
        request.headers = {
            "user-agent": "Chrome",
            "accept-language": "ru-RU,ru;q=0.9,en;q=0.8",
        }
        request.client.host = "192.0.2.1"

        assert extract_fingerprint(request).accept_language == "ru"


class TestSuspiciousActivityEvent:
    """Tests for SuspiciousActivityEvent."""

    def test_to_log_record(self):
        user_uuid = uuid.UUID("00000000-0000-0000-0000-000000000042")
        session_uuid = uuid.UUID("00000000-0000-0000-0000-000000000100")
        event = SuspiciousActivityEvent(
            user_id=user_uuid,
            session_id=session_uuid,
            event_type="fingerprint_mismatch",
            details={
                "mismatched_fields": ["user_agent"],
                "stored_hash": "prior-characteristics",
                "current_hash": "new-characteristics",
                "current_ip": "192.0.2.1",
            },
            timestamp=datetime(2024, 1, 15, 10, 30, 0, tzinfo=UTC),
            severity="high",
        )

        record = event.to_log_record()

        assert record["event"] == "suspicious_activity"
        assert record["user_id"] == user_uuid
        assert "session_id" not in record
        assert {"stored_hash", "current_hash", "current_ip"}.isdisjoint(record)
        assert event.session_id == session_uuid
        assert event.details["current_ip"] == "192.0.2.1"
        assert record["event_type"] == "fingerprint_mismatch"
        assert record["severity"] == "high"
        assert record["mismatched_fields"] == ["user_agent"]


class TestSuspiciousActivityDetector:
    """Tests for SuspiciousActivityDetector class."""

    def _uid(self, n: int = 1) -> uuid.UUID:
        """Generate a deterministic test UUID."""
        return uuid.UUID(f"00000000-0000-0000-0000-{n:012d}")

    def test_check_fingerprint_mismatch_no_mismatch(self):
        detector = SuspiciousActivityDetector()
        fp = SessionFingerprint(
            user_agent="Chrome",
            accept_language="en",
            ip_address="1.2.3.4",
            fingerprint_hash="abc",
        )

        result = detector.check_fingerprint_mismatch(self._uid(1), self._uid(1), fp, fp)
        assert result is None

    def test_check_fingerprint_mismatch_user_agent_change(self):
        detector = SuspiciousActivityDetector()
        fp1 = SessionFingerprint(
            user_agent="Chrome",
            accept_language="en",
            ip_address="1.2.3.4",
            fingerprint_hash="abc",
        )
        fp2 = SessionFingerprint(
            user_agent="Firefox",
            accept_language="en",
            ip_address="1.2.3.4",
            fingerprint_hash="def",
        )

        result = detector.check_fingerprint_mismatch(
            self._uid(1), self._uid(1), fp1, fp2
        )

        assert result is not None
        assert result.severity == "high"
        assert result.event_type == "fingerprint_mismatch"


class TestGlobalDetector:
    """Tests for get_suspicious_activity_detector function."""

    def test_returns_same_instance(self):
        detector1 = get_suspicious_activity_detector()
        detector2 = get_suspicious_activity_detector()
        assert detector1 is detector2


def test_get_client_ip_resolves_forwarded_client_only_through_trusted_proxy(
    monkeypatch,
):
    """Session fingerprints use the central resolver, not the raw peer."""
    from starlette.datastructures import Headers

    from app.core.config import settings

    monkeypatch.setattr(settings, "trusted_proxies_list", ["10.0.0.0/8"])
    request = MagicMock()
    request.client.host = "10.0.0.5"
    request.headers = Headers({"X-Forwarded-For": "203.0.113.8"})

    assert _get_client_ip(request) == "203.0.113.8"

    # Without a configured proxy the forwarded header stays untrusted.
    monkeypatch.setattr(settings, "trusted_proxies_list", [])
    assert _get_client_ip(request) == "10.0.0.5"


def _fingerprint(
    value: str, *, agent: str = "UA", language: str = "en", ip: str = "10.0.0.1"
) -> SessionFingerprint:
    return SessionFingerprint(
        user_agent=agent,
        accept_language=language,
        ip_address=ip,
        fingerprint_hash=value,
    )


@pytest.mark.parametrize(
    ("changes", "severity", "level", "mismatched"),
    [
        ({"agent": "other"}, "high", "warning", ["user_agent"]),
        (
            {"language": "ru", "ip": "10.0.0.2"},
            "medium",
            "info",
            ["accept_language", "ip_address"],
        ),
        ({"ip": "10.0.0.2"}, "low", "debug", ["ip_address"]),
    ],
)
def test_mismatch_is_logged_at_the_level_of_its_severity(
    changes, severity, level, mismatched
):
    detector = SuspiciousActivityDetector()

    with captured_log_events(fingerprint_module) as events:
        event = detector.check_fingerprint_mismatch(
            uuid.UUID(int=7),
            uuid.uuid4(),
            _fingerprint("a"),
            _fingerprint("b", **changes),
        )

    assert event is not None
    assert event.severity == severity
    assert events == [
        {
            "event": "Suspicious activity detected",
            "log_level": level,
            "extra": {
                "event": "suspicious_activity",
                "user_id": uuid.UUID(int=7),
                "event_type": "fingerprint_mismatch",
                "severity": severity,
                "timestamp": event.timestamp.isoformat(),
                "mismatched_fields": mismatched,
            },
        }
    ]
    assert event.details == {
        "mismatched_fields": mismatched,
        "stored_hash": "a",
        "current_hash": "b",
        "current_ip": changes.get("ip", "10.0.0.1"),
    }
    assert event.timestamp.utcoffset() == timedelta(0)


@pytest.mark.parametrize(
    ("header", "language"),
    [
        ("de;q=0.9", "de"),
        ("de;a;b", "de"),
        (" FR ;q=1, en", "fr"),
        ("en-US,de", "en"),
        ("zh-Hant-TW", "zh"),
        ("a" * 101, "a" * 100),
    ],
)
def test_the_session_language_is_the_first_locale_without_region(header, language):
    request = Request(
        {"type": "http", "headers": [(b"accept-language", header.encode())]}
    )

    assert extract_fingerprint(request).accept_language == language


def test_a_request_without_browser_headers_has_an_empty_device():
    fingerprint = extract_fingerprint(Request({"type": "http", "headers": []}))

    assert (fingerprint.user_agent, fingerprint.accept_language) == ("", "")


def test_the_hash_follows_the_browser_and_the_language():
    def of(agent: str, language: str) -> SessionFingerprint:
        return extract_fingerprint(
            Request(
                {
                    "type": "http",
                    "headers": [
                        (b"user-agent", agent.encode()),
                        (b"accept-language", language.encode()),
                    ],
                }
            )
        )

    first = of("one", "en")
    assert len({first.fingerprint_hash, of("two", "en").fingerprint_hash}) == 2
    assert len({first.fingerprint_hash, of("one", "de").fingerprint_hash}) == 2
    assert of("a" * 501, "en").user_agent == "a" * 500


def test_a_mismatch_event_names_the_session_it_happened_in():
    event = SuspiciousActivityDetector().check_fingerprint_mismatch(
        uuid.UUID(int=7),
        uuid.UUID(int=8),
        _fingerprint("a"),
        _fingerprint("b", agent="other"),
    )

    assert event is not None
    assert event.session_id == uuid.UUID(int=8)


def test_fingerprint_is_stored_under_fixed_names() -> None:
    fingerprint = SessionFingerprint(
        user_agent="agent",
        accept_language="ru",
        ip_address="192.0.2.7",
        fingerprint_hash="digest",
    )

    assert fingerprint.to_dict() == {
        "user_agent": "agent",
        "accept_language": "ru",
        "ip_address": "192.0.2.7",
        "fingerprint_hash": "digest",
    }
