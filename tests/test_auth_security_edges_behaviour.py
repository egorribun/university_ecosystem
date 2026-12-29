"""Edge-case behavioural tests for password strength policy checks."""

from __future__ import annotations

import pytest

from app.auth import security


def _configure_policy(monkeypatch: pytest.MonkeyPatch, *, min_score: int) -> None:
    monkeypatch.setattr(security.settings, "password_min_length", 8)
    monkeypatch.setattr(security.settings, "password_max_length", 128)
    monkeypatch.setattr(security.settings, "password_require_uppercase", True)
    monkeypatch.setattr(security.settings, "password_require_lowercase", True)
    monkeypatch.setattr(security.settings, "password_require_digit", True)
    monkeypatch.setattr(security.settings, "password_require_special", True)
    monkeypatch.setattr(security.settings, "password_min_character_classes", 3)
    monkeypatch.setattr(security.settings, "password_zxcvbn_min_score", min_score)


def test_password_policy_omits_strength_check_when_min_score_is_zero(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    candidate = "Aa1!bbbbbbbb"
    _configure_policy(monkeypatch, min_score=0)
    calls: list[str] = []

    def _unexpected_zxcvbn(value: str) -> dict[str, int]:
        calls.append(value)
        raise AssertionError("should not run")

    monkeypatch.setattr(security, "zxcvbn", _unexpected_zxcvbn)

    hashed = security.get_password_hash_sync(candidate, locale="en")

    assert hashed.startswith("$argon2id$")
    assert calls == []


def test_password_policy_rejects_missing_strength_score_as_too_weak(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    candidate = "Aa1!bbbbbbbb"
    _configure_policy(monkeypatch, min_score=1)
    calls: list[str] = []

    def _missing_score(value: str) -> dict[str, int]:
        calls.append(value)
        return {}

    monkeypatch.setattr(security, "zxcvbn", _missing_score)

    with pytest.raises(security.PasswordPolicyError) as exc_info:
        security.get_password_hash_sync(candidate, locale="en")

    assert exc_info.value.code == "password_too_weak"
    assert str(exc_info.value) == "Password is too weak. Use a stronger password."
    assert calls == [candidate]


def test_password_policy_accepts_strength_score_equal_to_minimum(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    candidate = "Aa1!bbbbbbbb"
    _configure_policy(monkeypatch, min_score=1)
    calls: list[str] = []

    def _passing_score(value: str) -> dict[str, int]:
        calls.append(value)
        return {"score": 1}

    monkeypatch.setattr(security, "zxcvbn", _passing_score)

    hashed = security.get_password_hash_sync(candidate, locale="en")

    assert hashed.startswith("$argon2id$")
    assert calls == [candidate]
