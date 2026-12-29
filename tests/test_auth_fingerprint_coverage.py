"""Coverage for the previously-untested branches of app/auth/fingerprint.py.

Targets the severity classification of a mismatch and the request-derived
parts of a fingerprint.
"""

from __future__ import annotations

import uuid
from unittest.mock import MagicMock

from app.auth.fingerprint import (
    SessionFingerprint,
    SuspiciousActivityDetector,
    _compute_fingerprint_hash,
)
from tests.helpers.log_events import captured_log_events


def _fp(user_agent: str, accept_language: str, ip: str) -> SessionFingerprint:
    return SessionFingerprint(
        user_agent=user_agent,
        accept_language=accept_language,
        ip_address=ip,
        fingerprint_hash=_compute_fingerprint_hash(user_agent, accept_language, ip),
    )


def test_no_event_when_fingerprints_match() -> None:
    d = SuspiciousActivityDetector()
    fp = _fp("UA", "en", "1.1.1.1")
    # Same hash (UA + lang identical) → matches() short-circuits to None even
    # though the ip differs (ip is not part of the hash).
    other = _fp("UA", "en", "9.9.9.9")
    assert d.check_fingerprint_mismatch(uuid.uuid4(), uuid.uuid4(), fp, other) is None


def test_high_severity_when_user_agent_differs() -> None:
    d = SuspiciousActivityDetector()
    event = d.check_fingerprint_mismatch(
        uuid.uuid4(),
        uuid.uuid4(),
        _fp("UA1", "en", "1.1.1.1"),
        _fp("UA2", "en", "1.1.1.1"),
    )
    assert event is not None
    assert event.severity == "high"


def test_medium_severity_when_lang_and_ip_differ() -> None:
    # Same user_agent, both accept_language AND ip differ → >1 mismatch, no
    # user_agent → "medium" (the elif branch).
    d = SuspiciousActivityDetector()
    event = d.check_fingerprint_mismatch(
        uuid.uuid4(),
        uuid.uuid4(),
        _fp("UA", "en", "1.1.1.1"),
        _fp("UA", "fr", "2.2.2.2"),
    )
    assert event is not None
    assert event.severity == "medium"


def test_low_severity_when_only_language_differs() -> None:
    # Only accept_language differs → exactly 1 non-user_agent mismatch → "low".
    d = SuspiciousActivityDetector()
    event = d.check_fingerprint_mismatch(
        uuid.uuid4(),
        uuid.uuid4(),
        _fp("UA", "en", "1.1.1.1"),
        _fp("UA", "fr", "1.1.1.1"),
    )
    assert event is not None
    assert event.severity == "low"


def test_fingerprint_dict_conversion() -> None:
    fp = _fp("Mozilla", "en-US", "8.8.8.8")
    d = fp.to_dict()
    assert d["user_agent"] == "Mozilla"
    assert d["accept_language"] == "en-US"
    assert d["ip_address"] == "8.8.8.8"
    assert d["fingerprint_hash"] == fp.fingerprint_hash


def test_extract_fingerprint_and_client_ip() -> None:
    from fastapi import Request

    from app.auth.fingerprint import _get_client_ip, extract_fingerprint

    # 1. client host is present
    mock_request = MagicMock(spec=Request)
    mock_request.headers = {"user-agent": "Mozilla", "accept-language": "en"}
    mock_request.client.host = "1.2.3.4"
    fp = extract_fingerprint(mock_request)
    assert fp.user_agent == "Mozilla"
    assert fp.ip_address == "1.2.3.4"

    # 2. client is None
    mock_request_no_client = MagicMock(spec=Request)
    mock_request_no_client.headers = {"user-agent": "Mozilla", "accept-language": "en"}
    mock_request_no_client.client = None
    assert _get_client_ip(mock_request_no_client) == "unknown"


def test_fingerprint_mismatch_no_fields() -> None:
    # Test line 217: mismatches is empty but matches is False
    stored = SessionFingerprint("UA", "en", "1.1.1.1", "hash1")
    current = SessionFingerprint("UA", "en", "1.1.1.1", "hash2")
    d = SuspiciousActivityDetector()
    assert (
        d.check_fingerprint_mismatch(uuid.uuid4(), uuid.uuid4(), stored, current)
        is None
    )


def test_a_changed_language_alone_is_a_low_severity_record() -> None:
    from app.auth import fingerprint as fingerprint_module

    with captured_log_events(fingerprint_module) as events:
        event = SuspiciousActivityDetector().check_fingerprint_mismatch(
            uuid.uuid4(),
            uuid.uuid4(),
            _fp("agent", "en", "192.0.2.1"),
            _fp("agent", "ru", "192.0.2.1"),
        )

    assert event is not None
    assert event.severity == "low"
    assert [(entry["event"], entry["log_level"]) for entry in events] == [
        ("Suspicious activity detected", "debug")
    ]
