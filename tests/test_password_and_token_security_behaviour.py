"""Behavioural tests for password policy, breach checks, hashing, and JWT verification."""

from __future__ import annotations

import hashlib
from collections.abc import AsyncIterator, Iterator
from contextlib import contextmanager
from datetime import UTC, datetime, timedelta
from types import ModuleType, SimpleNamespace
from unittest.mock import patch

import httpx
import jwt
import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from structlog.typing import EventDict

from app.auth import security
from app.core.config import settings
from tests.helpers.log_events import captured_log_events

# Note: verify exact wording against app/core/localization/dictionary.py literals.
HIBP_UNAVAILABLE_EN = (
    "Unable to check the password against the breach database. Try again later."
)
HIBP_UNAVAILABLE_RU = "Не удалось проверить пароль по базе утечек. Попробуйте позже."
HIBP_COMPROMISED_EN = (
    "This password has appeared in data breaches. Choose a different password."
)
HIBP_COMPROMISED_RU = "Пароль был обнаружен в утечках данных. Выберите другой пароль."


@contextmanager
def _capture_security_events() -> Iterator[list[EventDict]]:
    """Capture structured events emitted via ``security._logger``."""
    bridge = ModuleType("security_log_bridge")
    bridge.__dict__["logger"] = security._logger
    with captured_log_events(bridge) as events:
        with patch.object(security, "_logger", bridge.__dict__["logger"]):
            yield events


@pytest.fixture(autouse=True)
async def _clean_hibp_client() -> AsyncIterator[None]:
    """Start and end each test with no cached HIBP HTTP client."""
    await security.close_hibp_client()
    yield
    await security.close_hibp_client()


def _make_rsa_pair() -> tuple[str, str]:
    """Generate a throwaway RSA key pair in PEM format."""
    private_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    private_pem = private_key.private_bytes(
        encoding=serialization.Encoding.PEM,
        format=serialization.PrivateFormat.PKCS8,
        encryption_algorithm=serialization.NoEncryption(),
    ).decode("ascii")
    public_pem = (
        private_key.public_key()
        .public_bytes(
            encoding=serialization.Encoding.PEM,
            format=serialization.PublicFormat.SubjectPublicKeyInfo,
        )
        .decode("ascii")
    )
    return private_pem, public_pem


def _token_claims(subject: str = "user-42") -> dict[str, object]:
    """Return valid JWT claims matching the configured audience and issuer."""
    now = datetime.now(UTC)
    return {
        "sub": subject,
        "aud": settings.jwt_audience,
        "iss": settings.jwt_issuer,
        "jti": "jti-sample-1",
        "iat": now,
        "nbf": now,
        "exp": now + timedelta(minutes=10),
    }


def _wrap_async_client(
    handler: httpx.MockTransport,
) -> tuple[list[httpx.AsyncClient], object]:
    """Return a wrapper factory that injects a MockTransport into real AsyncClient."""
    created: list[httpx.AsyncClient] = []
    real_async_client = httpx.AsyncClient

    def _factory(**kwargs: object) -> httpx.AsyncClient:
        client = real_async_client(transport=handler, **kwargs)
        created.append(client)
        return client

    return created, _factory


def _hibp_suffix(candidate: str) -> tuple[str, str]:
    digest = (
        hashlib.sha1(candidate.encode("utf-8"), usedforsecurity=False)
        .hexdigest()
        .upper()
    )
    return digest[:5], digest[5:]


@pytest.mark.asyncio
async def test_close_hibp_client_is_safe_when_absent_and_closes_created_client(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def _handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, text=f"{'a' * 35}:1\n")

    monkeypatch.setattr(settings, "password_hibp_api_url", "https://hibp.invalid/range")
    monkeypatch.setattr(settings, "password_hibp_fail_open", False)
    created, factory = _wrap_async_client(httpx.MockTransport(_handler))
    monkeypatch.setattr(security.httpx, "AsyncClient", factory)

    await security.close_hibp_client()
    await security.validate_password_hibp("MapleRiver9!Oak", locale="en")
    assert len(created) == 1
    assert not created[0].is_closed

    await security.close_hibp_client()
    assert created[0].is_closed

    await security.validate_password_hibp("MapleRiver9!Oak", locale="en")
    assert len(created) == 2
    assert not created[1].is_closed
    assert created[1] is not created[0]


@pytest.mark.asyncio
async def test_hibp_client_sends_exact_header_casing_and_accepts_padding_record(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    sample = "MapleRiver9!Oak"
    prefix, suffix = _hibp_suffix(sample)
    seen_requests: list[httpx.Request] = []

    def _handler(request: httpx.Request) -> httpx.Response:
        seen_requests.append(request)
        body = "\n".join(
            [
                f"{suffix.lower()}:000",
                f"{'a' * 35}:3",
            ]
        )
        return httpx.Response(200, text=body)

    monkeypatch.setattr(
        settings, "password_hibp_api_url", "https://hibp.invalid/range/"
    )
    monkeypatch.setattr(settings, "password_hibp_fail_open", False)
    _created, factory = _wrap_async_client(httpx.MockTransport(_handler))
    monkeypatch.setattr(security.httpx, "AsyncClient", factory)

    await security.validate_password_hibp(sample, locale="en")

    assert len(seen_requests) == 1
    req = seen_requests[0]
    assert str(req.url) == f"https://hibp.invalid/range/{prefix}"
    assert (b"User-Agent", b"UniversityEcosystem/1.0") in req.headers.raw
    assert (b"Add-Padding", b"true") in req.headers.raw


@pytest.mark.asyncio
async def test_hibp_detects_lowercase_matching_suffix_with_positive_count(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    sample = "MapleRiver9!Oak"
    _prefix, suffix = _hibp_suffix(sample)

    def _handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, text=f"{suffix.lower()}:7\n")

    monkeypatch.setattr(settings, "password_hibp_api_url", "https://hibp.invalid/range")
    monkeypatch.setattr(settings, "password_hibp_fail_open", False)
    _created, factory = _wrap_async_client(httpx.MockTransport(_handler))
    monkeypatch.setattr(security.httpx, "AsyncClient", factory)

    with pytest.raises(security.PasswordPolicyError) as caught_en:
        await security.validate_password_hibp(sample, locale="en")
    assert caught_en.value.code == "password_breached"
    assert str(caught_en.value) == HIBP_COMPROMISED_EN

    with pytest.raises(security.PasswordPolicyError) as caught_ru:
        await security.validate_password_hibp(sample, locale="ru")
    assert caught_ru.value.code == "password_breached"
    assert str(caught_ru.value) == HIBP_COMPROMISED_RU


@pytest.mark.asyncio
async def test_hibp_request_error_fails_closed_by_default_and_logs_event(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    error = httpx.ConnectError("network unreachable")

    def _handler(_request: httpx.Request) -> httpx.Response:
        raise error

    hibp_url = "https://hibp.invalid/range"
    minimal_settings = SimpleNamespace()
    minimal_settings.password_hibp_api_url = hibp_url
    minimal_settings.password_hibp_timeout_seconds = 5
    monkeypatch.setattr(security, "settings", minimal_settings)
    _created, factory = _wrap_async_client(httpx.MockTransport(_handler))
    monkeypatch.setattr(security.httpx, "AsyncClient", factory)

    with _capture_security_events() as events:
        with pytest.raises(security.PasswordPolicyError) as caught:
            await security.validate_password_hibp("MapleRiver9!Oak", locale="ru")

    assert caught.value.code == "password_check_unavailable"
    assert str(caught.value) == HIBP_UNAVAILABLE_RU
    assert events == [
        {
            "event": "External breach lookup failed (fail-%s): %s",
            "log_level": "warning",
            "positional_args": ("closed", error),
        }
    ]


@pytest.mark.asyncio
async def test_hibp_request_error_allows_when_fail_open_enabled(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    error = httpx.ConnectError("network unreachable")

    def _handler(_request: httpx.Request) -> httpx.Response:
        raise error

    monkeypatch.setattr(settings, "password_hibp_api_url", "https://hibp.invalid/range")
    monkeypatch.setattr(settings, "password_hibp_fail_open", True)
    _created, factory = _wrap_async_client(httpx.MockTransport(_handler))
    monkeypatch.setattr(security.httpx, "AsyncClient", factory)

    with _capture_security_events() as events:
        await security.validate_password_hibp("MapleRiver9!Oak", locale="en")

    assert events == [
        {
            "event": "External breach lookup failed (fail-%s): %s",
            "log_level": "warning",
            "positional_args": ("open", error),
        }
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("status_code", "body"),
    [
        (503, "service unavailable"),
        (200, ""),
        (200, "not-a-record"),
    ],
)
async def test_hibp_bad_responses_respect_fail_closed_and_fail_open(
    monkeypatch: pytest.MonkeyPatch,
    status_code: int,
    body: str,
) -> None:
    def _handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(status_code, text=body)

    monkeypatch.setattr(settings, "password_hibp_api_url", "https://hibp.invalid/range")
    _created, factory = _wrap_async_client(httpx.MockTransport(_handler))
    monkeypatch.setattr(security.httpx, "AsyncClient", factory)

    monkeypatch.setattr(settings, "password_hibp_fail_open", False)
    with _capture_security_events() as closed_events:
        with pytest.raises(security.PasswordPolicyError) as caught_ru:
            await security.validate_password_hibp("MapleRiver9!Oak", locale="ru")
    assert caught_ru.value.code == "password_check_unavailable"
    assert str(caught_ru.value) == HIBP_UNAVAILABLE_RU
    assert len(closed_events) == 1
    assert closed_events[0]["log_level"] == "warning"

    with pytest.raises(security.PasswordPolicyError) as caught_en:
        await security.validate_password_hibp("MapleRiver9!Oak", locale="en")
    assert caught_en.value.code == "password_check_unavailable"
    assert str(caught_en.value) == HIBP_UNAVAILABLE_EN

    monkeypatch.setattr(settings, "password_hibp_fail_open", True)
    with _capture_security_events() as open_events:
        await security.validate_password_hibp("MapleRiver9!Oak", locale="ru")
    assert len(open_events) == 1
    assert open_events[0]["log_level"] == "warning"


def test_password_policy_length_boundaries_and_localization(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(settings, "password_min_length", 12)
    monkeypatch.setattr(settings, "password_max_length", 20)
    monkeypatch.setattr(settings, "password_require_uppercase", False)
    monkeypatch.setattr(settings, "password_require_lowercase", False)
    monkeypatch.setattr(settings, "password_require_digit", False)
    monkeypatch.setattr(settings, "password_require_special", False)
    monkeypatch.setattr(settings, "password_min_character_classes", 0)
    monkeypatch.setattr(settings, "password_zxcvbn_min_score", 0)

    with pytest.raises(security.PasswordPolicyError) as short_en:
        security.get_password_hash_sync("a" * 11, locale="en")
    assert short_en.value.code == "password_too_short"
    assert str(short_en.value) == "Password must be between 12 and 20 characters long."

    with pytest.raises(security.PasswordPolicyError) as short_ru:
        security.get_password_hash_sync("a" * 11, locale="ru")
    assert short_ru.value.code == "password_too_short"
    assert str(short_ru.value) == "Пароль должен содержать от 12 до 20 символов."

    assert security.get_password_hash_sync("a" * 12, locale="en").startswith(
        "$argon2id$"
    )
    assert security.get_password_hash_sync("a" * 20, locale="en").startswith(
        "$argon2id$"
    )

    with pytest.raises(security.PasswordPolicyError) as long_err:
        security.get_password_hash_sync("a" * 21, locale="en")
    assert long_err.value.code == "password_too_long"
    assert str(long_err.value) == "Password must be between 12 and 20 characters long."


def test_password_policy_required_classes_all_missing_cases(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(settings, "password_min_length", 12)
    monkeypatch.setattr(settings, "password_max_length", 50)
    monkeypatch.setattr(settings, "password_require_uppercase", True)
    monkeypatch.setattr(settings, "password_require_lowercase", True)
    monkeypatch.setattr(settings, "password_require_digit", True)
    monkeypatch.setattr(settings, "password_require_special", True)
    monkeypatch.setattr(settings, "password_min_character_classes", 0)
    monkeypatch.setattr(settings, "password_zxcvbn_min_score", 0)

    cases = [
        ("lower12345!@", "uppercase letters", "заглавные буквы"),
        ("UPPER12345!@", "lowercase letters", "строчные буквы"),
        ("UpperLower!@", "digits", "цифры"),
        ("UpperLower12", "symbols", "специальные символы"),
        ("lowercase!@#", "uppercase letters, digits", "заглавные буквы, цифры"),
    ]
    for candidate, expected_en, expected_ru in cases:
        with pytest.raises(security.PasswordPolicyError) as err_en:
            security.get_password_hash_sync(candidate, locale="en")
        assert err_en.value.code == "password_missing_classes"
        assert str(err_en.value) == f"Password must include: {expected_en}."

        with pytest.raises(security.PasswordPolicyError) as err_ru:
            security.get_password_hash_sync(candidate, locale="ru")
        assert err_ru.value.code == "password_missing_classes"
        assert str(err_ru.value) == f"Пароль должен содержать: {expected_ru}."

    assert security.get_password_hash_sync("UpperLower1!", locale="en").startswith(
        "$argon2id$"
    )


def test_password_policy_min_character_classes_counts_each_present_class_once(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(settings, "password_min_length", 12)
    monkeypatch.setattr(settings, "password_max_length", 50)
    monkeypatch.setattr(settings, "password_require_uppercase", False)
    monkeypatch.setattr(settings, "password_require_lowercase", False)
    monkeypatch.setattr(settings, "password_require_digit", False)
    monkeypatch.setattr(settings, "password_require_special", False)
    monkeypatch.setattr(settings, "password_min_character_classes", 3)
    monkeypatch.setattr(settings, "password_zxcvbn_min_score", 0)

    with pytest.raises(security.PasswordPolicyError) as err_en:
        security.get_password_hash_sync("ABCDEFabcdef", locale="en")
    assert err_en.value.code == "password_missing_classes"
    assert str(err_en.value) == (
        "Password must include at least 3 of the following categories: "
        "uppercase letters, lowercase letters, digits, symbols."
    )

    with pytest.raises(security.PasswordPolicyError) as err_ru:
        security.get_password_hash_sync("ABCDEFabcdef", locale="ru")
    assert err_ru.value.code == "password_missing_classes"
    assert str(err_ru.value) == (
        "Пароль должен содержать минимум 3 из следующих категорий: "
        "заглавные буквы, строчные буквы, цифры, специальные символы."
    )

    assert security.get_password_hash_sync("GHIJKLghj123", locale="en").startswith(
        "$argon2id$"
    )


def test_password_policy_strength_thresholds(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(settings, "password_min_length", 12)
    monkeypatch.setattr(settings, "password_max_length", 100)
    monkeypatch.setattr(settings, "password_require_uppercase", False)
    monkeypatch.setattr(settings, "password_require_lowercase", False)
    monkeypatch.setattr(settings, "password_require_digit", False)
    monkeypatch.setattr(settings, "password_require_special", False)
    monkeypatch.setattr(settings, "password_min_character_classes", 0)

    monkeypatch.setattr(settings, "password_zxcvbn_min_score", 1)
    with pytest.raises(security.PasswordPolicyError) as weak_en:
        security.get_password_hash_sync("bbbbbbbbbbbb", locale="en")
    assert weak_en.value.code == "password_too_weak"
    assert str(weak_en.value) == "Password is too weak. Use a stronger password."

    with pytest.raises(security.PasswordPolicyError) as weak_ru:
        security.get_password_hash_sync("bbbbbbbbbbbb", locale="ru")
    assert weak_ru.value.code == "password_too_weak"
    assert (
        str(weak_ru.value)
        == "Пароль слишком простой. Используйте более сложный пароль."
    )

    # "Aa1!aaaaaaaa" scores exactly 2 with zxcvbn.
    monkeypatch.setattr(settings, "password_zxcvbn_min_score", 2)
    assert security.get_password_hash_sync("Aa1!aaaaaaaa", locale="en").startswith(
        "$argon2id$"
    )

    monkeypatch.setattr(settings, "password_zxcvbn_min_score", 3)
    with pytest.raises(security.PasswordPolicyError) as below_three:
        security.get_password_hash_sync("Aa1!aaaaaaaa", locale="en")
    assert below_three.value.code == "password_too_weak"

    assert security.get_password_hash_sync("MapleRiver9!Oak", locale="en").startswith(
        "$argon2id$"
    )


@pytest.mark.asyncio
async def test_hashing_and_verification_enforce_policy_and_round_trip(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(settings, "password_min_length", 12)
    monkeypatch.setattr(settings, "password_max_length", 100)
    monkeypatch.setattr(settings, "password_require_uppercase", True)
    monkeypatch.setattr(settings, "password_require_lowercase", True)
    monkeypatch.setattr(settings, "password_require_digit", True)
    monkeypatch.setattr(settings, "password_require_special", True)
    monkeypatch.setattr(settings, "password_min_character_classes", 3)
    monkeypatch.setattr(settings, "password_zxcvbn_min_score", 2)

    with pytest.raises(security.PasswordPolicyError) as sync_err:
        security.get_password_hash_sync("short", locale="ru")
    assert sync_err.value.code == "password_too_short"
    assert str(sync_err.value) == "Пароль должен содержать от 12 до 100 символов."

    with pytest.raises(security.PasswordPolicyError) as async_err:
        await security.get_password_hash("short", locale="ru")
    assert async_err.value.code == "password_too_short"
    assert str(async_err.value) == "Пароль должен содержать от 12 до 100 символов."

    strong = "MapleRiver9!Oak"
    digest_sync = security.get_password_hash_sync(strong)
    assert digest_sync.startswith("$argon2id$")
    assert security.verify_password_sync(strong, digest_sync) is True
    assert security.verify_password_sync("WrongRiver9!Oak", digest_sync) is False

    digest_async = await security.get_password_hash(strong)
    assert digest_async.startswith("$argon2id$")
    assert await security.verify_password(strong, digest_async) is True
    assert await security.verify_password("WrongRiver9!Oak", digest_async) is False


def test_verify_password_sync_rejects_malformed_and_unsupported_hashes() -> None:
    with _capture_security_events() as malformed_events:
        assert (
            security.verify_password_sync("MapleRiver9!Oak", "$argon2id$corrupt")
            is False
        )
    assert malformed_events == [
        {
            "event": (
                "argon2 verify raised unexpected error for $argon2id$ hash — "
                "returning False (no bcrypt fallback): %s"
            ),
            "log_level": "warning",
            "positional_args": ("VerificationError",),
        }
    ]

    with _capture_security_events() as unsupported_events:
        assert (
            security.verify_password_sync("MapleRiver9!Oak", "$2b$12$unsupported")
            is False
        )
    assert unsupported_events == [
        {
            "event": (
                "unsupported_password_hash_rejected: only argon2id hashes are accepted; "
                "the user must reset their password"
            ),
            "log_level": "warning",
        }
    ]


def test_decode_token_rejects_missing_and_unknown_kid_with_log_events(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    signing_material = "unit-test-hmac-signing-value-32chars"
    monkeypatch.setattr(settings, "algorithm", "HS256")
    monkeypatch.setattr(settings, "jwt_signing_keys", [f"active:{signing_material}"])

    missing_kid = jwt.encode(_token_claims(), signing_material, algorithm="HS256")
    with _capture_security_events() as missing_events:
        assert security.decode_token(missing_kid) is None
    assert missing_events == [
        {
            "event": "JWT rejected",
            "log_level": "warning",
            "reason": "missing kid header",
        }
    ]

    unknown_kid = jwt.encode(
        _token_claims(),
        signing_material,
        algorithm="HS256",
        headers={"kid": "retired-key"},
    )
    with _capture_security_events() as unknown_events:
        assert security.decode_token(unknown_kid) is None
    assert unknown_events == [
        {
            "event": "JWT rejected",
            "log_level": "warning",
            "reason": "unknown kid",
            "kid": "retired-key",
        }
    ]


def test_decode_token_hs256_accepts_secret_with_pem_like_prefix(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    pem_prefix = "-----" + "BEGIN " + "PRIVATE KEY" + "-----" + "-hmac-material"
    monkeypatch.setattr(settings, "algorithm", "HS256")
    monkeypatch.setattr(settings, "jwt_signing_keys", [f"hs-kid:{pem_prefix}"])

    token = jwt.encode(
        _token_claims("hs-user"),
        pem_prefix,
        algorithm="HS256",
        headers={"kid": "hs-kid"},
    )
    decoded = security.decode_token(token)

    assert decoded is not None
    assert decoded["sub"] == "hs-user"
    assert decoded["aud"] == settings.jwt_audience
    assert decoded["iss"] == settings.jwt_issuer


def test_decode_token_rs256_verifies_private_and_public_pem_and_rejects_broken_pem(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    private_pem, public_pem = _make_rsa_pair()
    monkeypatch.setattr(settings, "algorithm", "RS256")

    monkeypatch.setattr(settings, "jwt_signing_keys", [f"rs-priv:{private_pem}"])
    priv_token = jwt.encode(
        _token_claims("rs-priv-user"),
        private_pem,
        algorithm="RS256",
        headers={"kid": "rs-priv"},
    )
    priv_decoded = security.decode_token(priv_token)
    assert priv_decoded is not None
    assert priv_decoded["sub"] == "rs-priv-user"

    monkeypatch.setattr(settings, "jwt_signing_keys", [f"rs-pub:{public_pem}"])
    pub_token = jwt.encode(
        _token_claims("rs-pub-user"),
        private_pem,
        algorithm="RS256",
        headers={"kid": "rs-pub"},
    )
    pub_decoded = security.decode_token(pub_token)
    assert pub_decoded is not None
    assert pub_decoded["sub"] == "rs-pub-user"

    broken_pem = private_pem[:120]
    monkeypatch.setattr(settings, "jwt_signing_keys", [f"rs-bad:{broken_pem}"])
    bad_token = jwt.encode(
        _token_claims("rs-bad-user"),
        private_pem,
        algorithm="RS256",
        headers={"kid": "rs-bad"},
    )
    with _capture_security_events() as bad_events:
        assert security.decode_token(bad_token) is None
    assert len(bad_events) == 1
    assert bad_events[0]["log_level"] == "error"
    assert (
        bad_events[0]["event"]
        == "Failed to extract public key from PEM for RS256 verification: %s"
    )
