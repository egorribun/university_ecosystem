from __future__ import annotations

import asyncio
import hashlib
import io
import os
import threading
import uuid
from collections.abc import Generator
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime, timedelta, tzinfo
from typing import Any
from unittest.mock import AsyncMock, MagicMock, PropertyMock, mock_open, patch

import httpx
import jwt
import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from zxcvbn import zxcvbn

import app.auth.security as sec
from app.auth.security import (
    _container_cpu_count,
    _format_password_class_labels,
    _get_cached_public_key_pem,
    close_hibp_client,
    decode_token,
    get_password_hash_sync,
    validate_password_hibp,
    verify_and_update_password_sync,
    verify_password_sync,
)
from app.core.config import settings


@pytest.fixture(autouse=True)
def reset_hibp_client() -> Generator[None]:
    sec._hibp_client = None
    yield
    sec._hibp_client = None


def test_container_cpu_count_cgroups_v1() -> None:
    # 1. Successful quota/period parsing
    m_open = mock_open()
    m_open.side_effect = lambda path, *args, **kwargs: mock_open(
        read_data="100000" if "quota" in path else "50000"
    )()

    with patch("builtins.open", m_open):
        with patch(
            "os.sched_getaffinity", create=True, side_effect=NotImplementedError
        ):
            val = _container_cpu_count()
            assert val == 2

    # 2. quota <= 0 or period <= 0 (causes fallback to os.cpu_count)
    m_open_zero = mock_open()
    m_open_zero.side_effect = lambda path, *args, **kwargs: mock_open(
        read_data="0" if "quota" in path else "50000"
    )()

    with patch("builtins.open", m_open_zero):
        with patch(
            "os.sched_getaffinity", create=True, side_effect=NotImplementedError
        ):
            val = _container_cpu_count()
            assert val == (os.cpu_count() or 2)


def test_container_cpu_count_cgroups_v2_quota_precedes_affinity() -> None:
    """A cgroups v2 CPU quota must beat an unrestricted host affinity mask."""

    def fake_open(path: str, *args: Any, **kwargs: Any) -> io.StringIO:
        if path == "/sys/fs/cgroup/cpu.max":
            return io.StringIO("200000 100000\n")
        raise FileNotFoundError(path)

    with (
        patch("builtins.open", side_effect=fake_open),
        patch("os.sched_getaffinity", return_value=set(range(64)), create=True),
    ):
        assert _container_cpu_count() == 2


def test_container_cpu_count_falls_back_when_cgroup_files_are_unavailable() -> None:
    """Use the host fallback when neither affinity nor cgroups are available."""
    with (
        patch.object(os, "sched_getaffinity", None, create=True),
        patch("builtins.open", side_effect=FileNotFoundError),
        patch("os.cpu_count", return_value=6),
    ):
        assert _container_cpu_count() == 6


def test_format_password_class_labels() -> None:
    labels = _format_password_class_labels(["uppercase", "digit"], locale="en")
    assert "uppercase letters" in labels
    assert "digits" in labels


def test_password_policy_missing_classes(monkeypatch) -> None:
    monkeypatch.setattr(settings, "password_require_uppercase", True)
    monkeypatch.setattr(settings, "password_require_digit", True)
    monkeypatch.setattr(settings, "password_require_lowercase", False)
    monkeypatch.setattr(settings, "password_require_special", False)
    candidate = "abcdefghijkl"
    assert len(candidate) == 12
    assert candidate.isalpha() and candidate.islower()

    with pytest.raises(ValueError) as exc:
        get_password_hash_sync(candidate, validate_policy=True, locale="en")
    assert "uppercase letters" in str(exc.value)
    assert "digits" in str(exc.value)


def test_password_policy_min_classes(monkeypatch) -> None:
    # 1. Trigger min_classes check
    monkeypatch.setattr(settings, "password_require_uppercase", False)
    monkeypatch.setattr(settings, "password_require_lowercase", False)
    monkeypatch.setattr(settings, "password_require_digit", False)
    monkeypatch.setattr(settings, "password_require_special", False)
    monkeypatch.setattr(settings, "password_min_character_classes", 3)

    # Exactly two classes, with enough length and strength for both branches.
    candidate = "qv9nt2hkm8r3"
    assert len(candidate) == 12
    assert candidate.isalnum()
    assert any(char.islower() for char in candidate)
    assert any(char.isdigit() for char in candidate)
    assert not any(char.isupper() for char in candidate)
    assert zxcvbn(candidate)["score"] >= settings.password_zxcvbn_min_score
    with pytest.raises(ValueError) as exc:
        get_password_hash_sync(candidate, validate_policy=True, locale="en")
    assert "categories" in str(exc.value)

    # 2. min_classes is 0 (takes False branch of min_classes > 0)
    monkeypatch.setattr(settings, "password_min_character_classes", 0)
    hashed = get_password_hash_sync(candidate, validate_policy=True, locale="en")
    assert hashed.startswith("$argon2id$")


def test_password_policy_zxcvbn_score(monkeypatch) -> None:
    monkeypatch.setattr(settings, "password_zxcvbn_min_score", 3)

    # Length and all four classes pass; only the strength rule rejects this value.
    candidate = "Password1234!"
    assert 12 <= len(candidate) <= 200
    assert any(char.isupper() for char in candidate)
    assert any(char.islower() for char in candidate)
    assert any(char.isdigit() for char in candidate)
    assert any(not char.isalnum() for char in candidate)
    assert zxcvbn(candidate)["score"] == 1
    with pytest.raises(ValueError) as exc:
        get_password_hash_sync(candidate, validate_policy=True, locale="en")
    assert "weak" in str(exc.value)

    # 2. Strong password that passes zxcvbn checks (takes False branch of score < min_score)
    strong = "Tr0ub4dor&3!Xy7Mn-Qp"
    assert zxcvbn(strong)["score"] >= settings.password_zxcvbn_min_score
    hashed = get_password_hash_sync(strong, validate_policy=True, locale="en")
    assert hashed.startswith("$argon2id$")

    # 3. min_score is 0 (takes False branch of min_score > 0)
    monkeypatch.setattr(settings, "password_zxcvbn_min_score", 0)
    hashed2 = get_password_hash_sync(candidate, validate_policy=True, locale="en")
    assert hashed2.startswith("$argon2id$")


def test_get_password_hash_no_policy_validation() -> None:
    hashed = get_password_hash_sync("abc", validate_policy=False)
    assert hashed.startswith("$argon2id$")


def test_verify_password_sync_branches() -> None:
    from argon2 import PasswordHasher

    hasher = PasswordHasher()
    hashed = hasher.hash("password")
    assert verify_password_sync("wrong-password", hashed) is False
    assert verify_password_sync("password", "$argon2id$invalid-hash-structure") is False
    assert verify_password_sync("password", "legacy-hash-structure") is False


def test_verify_and_update_password_sync_branches() -> None:
    from argon2 import PasswordHasher

    hasher = PasswordHasher()
    hashed = hasher.hash("password")
    verified, new_hash = verify_and_update_password_sync("wrong-password", hashed)
    assert verified is False
    assert new_hash is None

    verified, new_hash = verify_and_update_password_sync(
        "password", "$argon2id$invalid"
    )
    assert verified is False
    assert new_hash is None

    verified, new_hash = verify_and_update_password_sync("password", "legacy-hash")
    assert verified is False
    assert new_hash is None

    legacy_hasher = PasswordHasher(memory_cost=8192, time_cost=1, parallelism=1)
    legacy_hash = legacy_hasher.hash("password")
    verified, new_hash = verify_and_update_password_sync("password", legacy_hash)
    assert verified is True
    assert new_hash is not None
    assert new_hash.startswith("$argon2id$")


def test_get_cached_public_key_pem_and_eviction() -> None:
    private_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    private_pem = private_key.private_bytes(
        encoding=serialization.Encoding.PEM,
        format=serialization.PrivateFormat.PKCS8,
        encryption_algorithm=serialization.NoEncryption(),
    ).decode("utf-8")

    pem1 = _get_cached_public_key_pem("kid-1", private_pem)
    pem2 = _get_cached_public_key_pem("kid-1", private_pem)
    assert pem1 == pem2

    # Reusing a kid for a rotated private key must derive a fresh public key.
    rotated_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    rotated_pem = rotated_key.private_bytes(
        encoding=serialization.Encoding.PEM,
        format=serialization.PrivateFormat.PKCS8,
        encryption_algorithm=serialization.NoEncryption(),
    ).decode("utf-8")
    rotated_public_pem = (
        rotated_key.public_key()
        .public_bytes(
            encoding=serialization.Encoding.PEM,
            format=serialization.PublicFormat.SubjectPublicKeyInfo,
        )
        .decode()
    )
    rotated = _get_cached_public_key_pem("kid-1", rotated_pem)
    assert rotated == rotated_public_pem
    assert rotated != pem1

    with patch.dict(sec._public_key_cache, {f"k{i}": f"v{i}" for i in range(32)}):
        pem3 = _get_cached_public_key_pem("new-kid", private_pem)
        assert pem3 is not None

    # Test double-checked lock: key added while waiting for lock
    class MockCacheLock:
        def __enter__(self) -> MockCacheLock:
            cache_key = "new-kid-2:" + hashlib.sha256(private_pem.encode()).hexdigest()
            sec._public_key_cache[cache_key] = "some-cached-pem"
            return self

        def __exit__(self, exc_type: Any, exc_val: Any, exc_tb: Any) -> None:
            pass

    with patch("app.auth.security._public_key_cache_lock", MockCacheLock()):
        pem4 = _get_cached_public_key_pem("new-kid-2", private_pem)
        assert pem4 == "some-cached-pem"


def test_decode_token_branches(monkeypatch) -> None:
    with patch(
        "app.core.config.Settings.jwt_signing_key_registry",
        new_callable=PropertyMock,
    ) as mock_registry:
        mock_registry.return_value = {}
        assert decode_token("some-token") is None

    # Token with invalid format raising JWTError
    assert decode_token("invalid-token-dots") is None

    now = datetime.now(UTC)
    payload = {
        "sub": "user-123",
        "aud": settings.jwt_audience,
        "iat": now,
        "nbf": now,
        "exp": now + timedelta(minutes=10),
        "jti": "some-jti",
    }
    test_hmac_key = "insecure-test-secret-32-chars-long"
    token_no_kid = jwt.encode(payload, test_hmac_key, algorithm="HS256")
    assert decode_token(token_no_kid) is None

    token_unknown_kid = jwt.encode(
        payload, test_hmac_key, algorithm="HS256", headers={"kid": "unknown"}
    )
    assert decode_token(token_unknown_kid) is None

    # Token with wrong signature (causes JWTError in loop verification)
    token_wrong_sig = jwt.encode(
        payload,
        "wrong-secret-key-32-chars-long-extra",
        algorithm="HS256",
        headers={"kid": "hskey"},
    )
    monkeypatch.setattr(
        settings,
        "jwt_signing_keys",
        ["hskey:another-secret-key-32-chars-long-extra"],
    )
    assert decode_token(token_wrong_sig) is None

    private_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    private_pem = private_key.private_bytes(
        encoding=serialization.Encoding.PEM,
        format=serialization.PrivateFormat.PKCS8,
        encryption_algorithm=serialization.NoEncryption(),
    ).decode("utf-8")

    public_pem = (
        private_key.public_key()
        .public_bytes(
            encoding=serialization.Encoding.PEM,
            format=serialization.PublicFormat.SubjectPublicKeyInfo,
        )
        .decode("utf-8")
    )

    valid_payload = {**payload, "iss": settings.jwt_issuer}
    rs256_token = jwt.encode(
        valid_payload, private_pem, algorithm="RS256", headers={"kid": "rskey"}
    )

    monkeypatch.setattr(settings, "algorithm", "RS256")

    # Pass the PEM string directly in python list (no replace is needed)
    monkeypatch.setattr(settings, "jwt_signing_keys", [f"rskey:{private_pem}"])
    decoded = decode_token(rs256_token)
    assert decoded is not None
    assert decoded["sub"] == "user-123"

    monkeypatch.setattr(settings, "jwt_signing_keys", [f"rskey:{public_pem}"])
    decoded2 = decode_token(rs256_token)
    assert decoded2 is not None
    assert decoded2["sub"] == "user-123"

    # Use a different kid to avoid cache hit
    rs256_token_invalid = jwt.encode(
        payload, private_pem, algorithm="RS256", headers={"kid": "rskey-invalid"}
    )
    monkeypatch.setattr(
        settings,
        "jwt_signing_keys",
        [  # pragma: allowlist secret
            "rskey-invalid:-----BEGIN PRIVATE KEY-----\ninvalid\n"  # pragma: allowlist secret
        ],
    )
    assert decode_token(rs256_token_invalid) is None


@pytest.mark.asyncio
async def test_validate_password_hibp_real_flow_and_errors() -> None:
    mock_resp = MagicMock()
    mock_resp.status_code = 200
    mock_resp.text = f"{'0' * 35}:0\n{'1' * 35}:0\n"

    mock_client = AsyncMock(spec=httpx.AsyncClient)
    mock_client.get = AsyncMock(return_value=mock_resp)
    mock_client.aclose = AsyncMock()

    with patch("app.auth.security.httpx.AsyncClient", return_value=mock_client):
        await validate_password_hibp(os.urandom(32).hex())
        assert sec._hibp_client is mock_client

        client = await sec._get_hibp_client()
        assert client is mock_client

        await close_hibp_client()
        assert sec._hibp_client is None
        mock_client.aclose.assert_awaited_once()

    # Test double-checked lock: _hibp_client initialized while waiting for lock
    class MockLock:
        async def __aenter__(self) -> MockLock:
            sec._hibp_client = "mocked-inside-lock"
            return self

        async def __aexit__(self, exc_type: Any, exc_val: Any, exc_tb: Any) -> None:
            pass

    with patch("app.auth.security._get_hibp_client_lock", return_value=MockLock()):
        sec._hibp_client = None
        client2 = await sec._get_hibp_client()
        assert client2 == "mocked-inside-lock"

    # Reset client after lock test
    sec._hibp_client = None

    from app.auth.security import _calculate_lookup_hash

    candidate = os.urandom(32).hex()
    sha1 = _calculate_lookup_hash(candidate)
    suffix = sha1[5:]
    mock_resp.text = f"{suffix}:INVALID_COUNT\n"

    mock_client.get = AsyncMock(return_value=mock_resp)
    with (
        patch("app.auth.security.httpx.AsyncClient", return_value=mock_client),
        patch.object(settings, "password_hibp_fail_open", False),
        patch("app.auth.security.translate", return_value="unavailable"),
        pytest.raises(ValueError, match="unavailable"),
    ):
        await validate_password_hibp(candidate)


@pytest.fixture(scope="module")
def rsa_private_pem() -> str:
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    return key.private_bytes(
        encoding=serialization.Encoding.PEM,
        format=serialization.PrivateFormat.PKCS8,
        encryption_algorithm=serialization.NoEncryption(),
    ).decode("utf-8")


def _claims() -> dict[str, Any]:
    now = datetime.now(UTC)
    return {
        "sub": "user-123",
        "aud": settings.jwt_audience,
        "iss": settings.jwt_issuer,
        "iat": now,
        "exp": now + timedelta(minutes=10),
        "jti": "some-jti",
    }


_HS_KEY = "signing-key-for-claim-checks-32-chars"


@pytest.fixture
def hs_registry(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(settings, "algorithm", "HS256")
    monkeypatch.setattr(settings, "jwt_signing_keys", [f"hskey:{_HS_KEY}"])


@pytest.mark.parametrize("claim", ["exp", "iat", "sub", "jti", "aud", "iss"])
def test_a_signed_token_without_a_required_claim_is_refused(
    hs_registry: None, claim: str
) -> None:
    claims = _claims()
    headers = {"kid": "hskey"}
    assert decode_token(jwt.encode(claims, _HS_KEY, headers=headers)) is not None

    del claims[claim]

    assert decode_token(jwt.encode(claims, _HS_KEY, headers=headers)) is None


@pytest.mark.parametrize(
    ("headers", "fields"),
    [
        (None, {"reason": "missing kid header"}),
        ({"kid": "retired"}, {"reason": "unknown kid", "kid": "retired"}),
    ],
    ids=["no-kid", "unknown-kid"],
)
def test_a_token_rejected_for_its_key_id_is_logged(
    hs_registry: None,
    monkeypatch: pytest.MonkeyPatch,
    headers: dict[str, str] | None,
    fields: dict[str, str],
) -> None:
    log = MagicMock()
    monkeypatch.setattr(sec, "_logger", log)

    assert decode_token(jwt.encode(_claims(), _HS_KEY, headers=headers)) is None

    log.warning.assert_called_once_with("JWT rejected", **fields)


def test_an_unusable_private_key_refuses_the_token_and_is_logged(
    monkeypatch: pytest.MonkeyPatch, rsa_private_pem: str
) -> None:
    broken = rsa_private_pem[:120]  # the PEM header with a truncated body
    monkeypatch.setattr(settings, "algorithm", "RS256")
    monkeypatch.setattr(settings, "jwt_signing_keys", [f"rskey:{broken}"])
    log = MagicMock()
    monkeypatch.setattr(sec, "_logger", log)
    token = jwt.encode(_claims(), _HS_KEY, headers={"kid": "rskey"})

    assert decode_token(token) is None

    log.error.assert_called_once()
    message, error = log.error.call_args.args
    assert message == (
        "Failed to extract public key from PEM for RS256 verification: %s"
    )
    assert isinstance(error, ValueError)


def test_a_key_derived_at_startup_is_not_derived_again_to_verify(
    monkeypatch: pytest.MonkeyPatch, rsa_private_pem: str
) -> None:
    monkeypatch.setattr(settings, "algorithm", "RS256")
    monkeypatch.setattr(settings, "jwt_signing_keys", [f"rskey:{rsa_private_pem}"])
    token = jwt.encode(
        _claims(), rsa_private_pem, algorithm="RS256", headers={"kid": "rskey"}
    )
    monkeypatch.setattr(sec, "_public_key_cache", {})
    _get_cached_public_key_pem("rskey", settings.jwt_signing_key_registry["rskey"])
    monkeypatch.setattr(
        sec.serialization,
        "load_pem_private_key",
        MagicMock(side_effect=AssertionError("derived again")),
    )

    decoded = decode_token(token)

    assert decoded is not None
    assert decoded["sub"] == "user-123"


def test_the_public_key_cache_holds_at_most_32_keys_dropping_the_oldest(
    monkeypatch: pytest.MonkeyPatch, rsa_private_pem: str
) -> None:
    monkeypatch.setattr(sec, "_public_key_cache", {f"k{i}": "pem" for i in range(32)})

    _get_cached_public_key_pem("new-kid", rsa_private_pem)

    assert len(sec._public_key_cache) == 32
    assert "k0" not in sec._public_key_cache
    assert "k1" in sec._public_key_cache


class _UnreadableHashHasher:
    def verify(self, hashed_password: str, password: str) -> bool:
        raise RuntimeError("corrupt parameters")


@pytest.mark.parametrize(
    ("check", "refusal", "logged"),
    [
        (
            verify_password_sync,
            False,
            "argon2 verify raised unexpected error for $argon2id$ hash — "
            "returning False (no bcrypt fallback): %s",
        ),
        (
            verify_and_update_password_sync,
            (False, None),
            "argon2 verify-and-update failed closed: %s",
        ),
    ],
    ids=["verify", "verify-and-update"],
)
def test_an_unreadable_argon2_hash_is_refused_and_logged_by_error_type(
    monkeypatch: pytest.MonkeyPatch,
    check: Any,
    refusal: object,
    logged: str,
) -> None:
    log = MagicMock()
    monkeypatch.setattr(sec, "_logger", log)
    monkeypatch.setattr(sec, "argon2_hasher", _UnreadableHashHasher())

    assert check("secret", "$argon2id$corrupt") == refusal

    log.warning.assert_called_once_with(logged, "RuntimeError")


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "operation",
    [
        lambda: sec.verify_password("secret", "$argon2id$stored"),
        lambda: sec.verify_and_update_password("secret", "$argon2id$stored"),
        lambda: sec.get_password_hash("secret", validate_policy=False),
    ],
    ids=["verify", "verify-and-update", "hash"],
)
async def test_password_work_runs_on_the_dedicated_auth_threads(
    monkeypatch: pytest.MonkeyPatch, operation: Any
) -> None:
    threads: list[str] = []

    class Hasher:
        def verify(self, hashed_password: str, password: str) -> bool:
            threads.append(threading.current_thread().name)
            return True

        def check_needs_rehash(self, hashed_password: str) -> bool:
            return False

        def hash(self, password: str) -> str:
            threads.append(threading.current_thread().name)
            return "$argon2id$new"

    monkeypatch.setattr(sec, "argon2_hasher", Hasher())
    with ThreadPoolExecutor(max_workers=1, thread_name_prefix="auth-probe") as pool:
        monkeypatch.setattr(sec, "_auth_executor", pool)
        await operation()

    assert threads == ["auth-probe_0"]


def test_bare_tokens_get_their_own_unique_identifier() -> None:
    first, second = (
        jwt.decode(sec._mint_pure_jwt("user-123"), options={"verify_signature": False})
        for _ in range(2)
    )

    assert first["jti"] != second["jti"]
    assert str(uuid.UUID(first["jti"])) == first["jti"]


@pytest.mark.parametrize(
    "primitive", ["_get_argon2_semaphore", "_get_hibp_client_lock"]
)
def test_auth_primitives_are_not_shared_between_event_loops(primitive: str) -> None:
    async def read() -> tuple[object, object]:
        return getattr(sec, primitive)(), getattr(sec, primitive)()

    loops = [asyncio.new_event_loop(), asyncio.new_event_loop()]
    try:
        first, second = [loop.run_until_complete(read()) for loop in loops]
    finally:
        for loop in loops:
            loop.close()

    assert first[0] is first[1]
    assert first[0] is not second[0]


def test_mint_pure_jwt_uses_utc_clock_and_sets_claims(
    hs_registry: None, monkeypatch: pytest.MonkeyPatch
) -> None:
    class _OffsetClock(datetime):
        @classmethod
        def now(cls, tz: tzinfo | None = None) -> datetime:
            if tz is None:
                return datetime(2026, 6, 15, 15, 0, 0)
            return datetime(2026, 6, 15, 12, 0, 0, tzinfo=UTC).astimezone(tz)

    monkeypatch.setattr(sec, "datetime", _OffsetClock)
    monkeypatch.setattr(settings, "jwt_active_kid", "hskey")

    token = sec._mint_pure_jwt(
        "user-42", expires_minutes=15, extra_claims={"role": "admin"}
    )
    header = jwt.get_unverified_header(token)
    decoded = jwt.decode(
        token,
        _HS_KEY,
        algorithms=["HS256"],
        audience=settings.jwt_audience,
        issuer=settings.jwt_issuer,
        options={"verify_exp": False, "verify_nbf": False},
    )
    assert header["kid"] == "hskey"
    assert decoded["sub"] == "user-42"
    assert decoded["aud"] == settings.jwt_audience
    assert decoded["iss"] == settings.jwt_issuer
    assert decoded["iat"] == 1781524800
    assert decoded["nbf"] == 1781524800
    assert decoded["exp"] == 1781525700
    assert decoded["is_active"] is True
    assert decoded["role"] == "admin"

    default_token = sec._mint_pure_jwt("user-42", extra_claims={"is_active": False})
    default_decoded = jwt.decode(
        default_token,
        _HS_KEY,
        algorithms=["HS256"],
        audience=settings.jwt_audience,
        issuer=settings.jwt_issuer,
        options={"verify_exp": False, "verify_nbf": False},
    )
    assert (
        default_decoded["exp"] == 1781524800 + settings.access_token_expire_minutes * 60
    )
    assert default_decoded["is_active"] is False


def test_validate_password_policy_length_boundaries_and_locales(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(settings, "password_min_length", 12)
    monkeypatch.setattr(settings, "password_max_length", 200)
    monkeypatch.setattr(settings, "password_require_uppercase", False)
    monkeypatch.setattr(settings, "password_require_lowercase", False)
    monkeypatch.setattr(settings, "password_require_digit", False)
    monkeypatch.setattr(settings, "password_require_special", False)
    monkeypatch.setattr(settings, "password_min_character_classes", 0)
    monkeypatch.setattr(settings, "password_zxcvbn_min_score", 0)

    sec._validate_password_policy("a" * 12, locale="en")
    sec._validate_password_policy("a" * 200, locale="en")

    for candidate, code in (
        ("a" * 11, "password_too_short"),
        ("a" * 201, "password_too_long"),
    ):
        with pytest.raises(sec.PasswordPolicyError) as exc_en:
            sec._validate_password_policy(candidate, locale="en")
        assert exc_en.value.code == code
        assert (
            str(exc_en.value) == "Password must be between 12 and 200 characters long."
        )

        with pytest.raises(sec.PasswordPolicyError) as exc_ru:
            sec._validate_password_policy(candidate, locale="ru")
        assert exc_ru.value.code == code
        assert str(exc_ru.value) == "Пароль должен содержать от 12 до 200 символов."


@pytest.mark.parametrize(
    ("setting_name", "missing_candidate", "passing_candidate", "en_label", "ru_label"),
    [
        (
            "password_require_uppercase",
            "abcdefgh12!@",
            "Abcdefgh12!@",
            "uppercase letters",
            "заглавные буквы",
        ),
        (
            "password_require_lowercase",
            "ABCDEFGH12!@",
            "aBCDEFGH12!@",
            "lowercase letters",
            "строчные буквы",
        ),
        (
            "password_require_digit",
            "ABCDEFGHab!@",
            "ABCDEFGHab1@",
            "digits",
            "цифры",
        ),
        (
            "password_require_special",
            "ABCDEFGHab12",
            "ABCDEFGHab1!",
            "symbols",
            "специальные символы",
        ),
    ],
)
def test_validate_password_policy_required_classes_each_rule_and_locale(
    monkeypatch: pytest.MonkeyPatch,
    setting_name: str,
    missing_candidate: str,
    passing_candidate: str,
    en_label: str,
    ru_label: str,
) -> None:
    for name in (
        "password_require_uppercase",
        "password_require_lowercase",
        "password_require_digit",
        "password_require_special",
    ):
        monkeypatch.setattr(settings, name, name == setting_name)
    monkeypatch.setattr(settings, "password_min_character_classes", 0)
    monkeypatch.setattr(settings, "password_zxcvbn_min_score", 0)

    sec._validate_password_policy(passing_candidate, locale="en")

    with pytest.raises(sec.PasswordPolicyError) as exc_en:
        sec._validate_password_policy(missing_candidate, locale="en")
    assert exc_en.value.code == "password_missing_classes"
    assert str(exc_en.value) == f"Password must include: {en_label}."

    with pytest.raises(sec.PasswordPolicyError) as exc_ru:
        sec._validate_password_policy(missing_candidate, locale="ru")
    assert exc_ru.value.code == "password_missing_classes"
    assert str(exc_ru.value) == f"Пароль должен содержать: {ru_label}."


def test_validate_password_policy_min_classes_boundaries_and_locales(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(settings, "password_require_uppercase", False)
    monkeypatch.setattr(settings, "password_require_lowercase", False)
    monkeypatch.setattr(settings, "password_require_digit", False)
    monkeypatch.setattr(settings, "password_require_special", False)
    monkeypatch.setattr(settings, "password_zxcvbn_min_score", 0)

    monkeypatch.setattr(settings, "password_min_character_classes", 1)
    with pytest.raises(sec.PasswordPolicyError) as exc_one:
        sec._validate_password_policy("中" * 12, locale="en")
    assert exc_one.value.code == "password_missing_classes"
    assert str(exc_one.value) == (
        "Password must include at least 1 of the following categories: "
        "uppercase letters, lowercase letters, digits, symbols."
    )

    monkeypatch.setattr(settings, "password_min_character_classes", 3)
    with pytest.raises(sec.PasswordPolicyError) as exc_en:
        sec._validate_password_policy("qv9nt2hkm8r3", locale="en")
    assert exc_en.value.code == "password_missing_classes"
    assert str(exc_en.value) == (
        "Password must include at least 3 of the following categories: "
        "uppercase letters, lowercase letters, digits, symbols."
    )

    with pytest.raises(sec.PasswordPolicyError) as exc_ru:
        sec._validate_password_policy("qv9nt2hkm8r3", locale="ru")
    assert exc_ru.value.code == "password_missing_classes"
    assert str(exc_ru.value) == (
        "Пароль должен содержать минимум 3 из следующих категорий: "
        "заглавные буквы, строчные буквы, цифры, специальные символы."
    )

    monkeypatch.setattr(settings, "password_min_character_classes", 2)
    sec._validate_password_policy("qv9nt2hkm8r3", locale="en")


def test_validate_password_policy_zxcvbn_truncation_and_strength_locales(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(settings, "password_require_uppercase", False)
    monkeypatch.setattr(settings, "password_require_lowercase", False)
    monkeypatch.setattr(settings, "password_require_digit", False)
    monkeypatch.setattr(settings, "password_require_special", False)
    monkeypatch.setattr(settings, "password_min_character_classes", 0)
    monkeypatch.setattr(settings, "password_zxcvbn_min_score", 2)

    strong = ("Tr0ub4dor&3!Xy7Mn-Qp" * 4)[:73]
    sec._validate_password_policy(strong, locale="en")

    weak = "a" * 73
    with pytest.raises(sec.PasswordPolicyError) as exc_en:
        sec._validate_password_policy(weak, locale="en")
    assert exc_en.value.code == "password_too_weak"
    assert str(exc_en.value) == "Password is too weak. Use a stronger password."

    with pytest.raises(sec.PasswordPolicyError) as exc_ru:
        sec._validate_password_policy(weak, locale="ru")
    assert exc_ru.value.code == "password_too_weak"
    assert (
        str(exc_ru.value) == "Пароль слишком простой. Используйте более сложный пароль."
    )


def test_decode_token_rejects_mismatched_issuer_and_audience(
    hs_registry: None,
) -> None:
    headers = {"kid": "hskey"}
    wrong_iss = {**_claims(), "iss": "https://wrong-issuer.invalid"}
    wrong_aud = {**_claims(), "aud": "wrong-audience"}

    assert decode_token(jwt.encode(wrong_iss, _HS_KEY, headers=headers)) is None
    assert decode_token(jwt.encode(wrong_aud, _HS_KEY, headers=headers)) is None


@pytest.mark.asyncio
async def test_get_password_hash_forwards_arguments_to_sync_hasher() -> None:
    with pytest.raises(sec.PasswordPolicyError) as exc:
        await sec.get_password_hash("short", locale="ru", validate_policy=True)
    assert exc.value.code == "password_too_short"
    assert str(exc.value) == "Пароль должен содержать от 12 до 200 символов."

    hashed = await sec.get_password_hash("short", validate_policy=False)
    assert hashed.startswith("$argon2id$")
    assert await sec.verify_password("short", hashed) is True
    assert await sec.verify_password("other", hashed) is False
