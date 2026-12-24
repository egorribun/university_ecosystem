import json

import pytest
from httpx import AsyncClient
from sqlalchemy import select

from app.auth.security import get_password_hash
from app.core.localization import translate
from app.models import ActiveSession

PROFILE_CACHE_HEADER = "X-Profile-Cache-Envelope"


async def _login(async_client: AsyncClient, email: str, password: str) -> str:
    response = await async_client.post(
        "/auth/login",
        data={"username": email, "password": password},
        headers={"Content-Type": "application/x-www-form-urlencoded"},
    )
    assert response.status_code == 200
    token = response.cookies.get("access_token_v2")
    assert token is not None
    async_client.cookies.delete("access_token_v2")
    csrf_refresh = await async_client.get("/auth/csrf-cookie")
    assert csrf_refresh.status_code == 200
    return str(token)


@pytest.mark.asyncio
@pytest.mark.parametrize("locale", ["en", "ru"])
async def test_profile_cache_missing_signing_key_localized(
    async_client: AsyncClient, user_factory, db_session, locale: str
):
    password = "ProfileLocale123!"
    hashed = await get_password_hash(password)
    user = await user_factory(hashed_password=hashed, is_active=True)

    token = await _login(async_client, user.email, password)
    session = (
        (
            await db_session.execute(
                select(ActiveSession)
                .where(ActiveSession.user_id == user.id)
                .order_by(ActiveSession.id.desc())
            )
        )
        .scalars()
        .first()
    )
    assert session is not None
    session.signing_key = ""
    await db_session.commit()

    response = await async_client.get(
        f"/users/me?lang={locale}",
        headers={
            "Authorization": f"Bearer {token}",
            PROFILE_CACHE_HEADER: json.dumps(
                {"version": 1, "expiresAt": 0, "data": {}, "signature": "stub"}
            ),
        },
    )

    assert response.status_code == 400
    assert response.json()["detail"] == translate(
        "errors.sessions.signing_key_missing", locale=locale
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("locale", ["en", "ru"])
async def test_profile_cache_invalid_envelope_localized(
    async_client: AsyncClient, user_factory, locale: str
):
    password = "ProfileInvalidEnvelope123!"
    hashed = await get_password_hash(password)
    user = await user_factory(hashed_password=hashed, is_active=True)

    token = await _login(async_client, user.email, password)
    response = await async_client.get(
        f"/users/me?lang={locale}",
        headers={
            "Authorization": f"Bearer {token}",
            PROFILE_CACHE_HEADER: "not-json",
        },
    )

    assert response.status_code == 400
    assert response.json()["detail"] == translate(
        "errors.profile_cache.invalid_envelope", locale=locale
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("locale", ["en", "ru"])
async def test_profile_cache_invalid_signature_localized(
    async_client: AsyncClient, user_factory, locale: str
):
    password = "ProfileInvalidSignature123!"
    hashed = await get_password_hash(password)
    user = await user_factory(hashed_password=hashed, is_active=True)

    token = await _login(async_client, user.email, password)
    envelope = json.dumps(
        {
            "version": 1,
            "expiresAt": 0,
            "data": {},
            "signature": "",
        }
    )
    response = await async_client.get(
        f"/users/me?lang={locale}",
        headers={
            "Authorization": f"Bearer {token}",
            PROFILE_CACHE_HEADER: envelope,
        },
    )

    assert response.status_code == 400
    assert response.json()["detail"] == translate(
        "errors.profile_cache.invalid_signature", locale=locale
    )


@pytest.mark.parametrize(
    ("envelope", "detail"),
    [
        pytest.param("[1]", "Некорректный конверт кэша профиля", id="not-an-object"),
        pytest.param(
            '{"version":1,"expiresAt":0,"data":{},"signature":5}',
            "Некорректная подпись конверта профиля",
            id="signature-not-text",
        ),
        pytest.param(
            '{"version":1,"expiresAt":0,"data":{},"signature":""}',
            "Некорректная подпись конверта профиля",
            id="empty-signature",
        ),
        pytest.param(
            '{"version":1,"expiresAt":0,"data":{},"signature":"stub"}',
            "Некорректная подпись конверта профиля",
            id="wrong-signature",
        ),
        pytest.param(
            '{"version":1,"expiresAt":0,"signature":"stub"}',
            "Некорректный конверт кэша профиля",
            id="missing-data",
        ),
    ],
)
def test_profile_cache_rejections_follow_the_request_locale(
    envelope: str, detail: str
) -> None:
    from types import SimpleNamespace

    from fastapi import HTTPException

    from app.api.users import _enforce_profile_cache_integrity

    request = SimpleNamespace(
        headers={"x-profile-cache-envelope": envelope, "Accept-Language": "ru"},
        query_params={},
        state=SimpleNamespace(
            active_session=SimpleNamespace(signing_key="envelope-test-key")
        ),
    )

    with pytest.raises(HTTPException) as exc_info:
        _enforce_profile_cache_integrity(request)

    assert exc_info.value.status_code == 400
    assert exc_info.value.detail == detail


@pytest.mark.parametrize(
    "expires_at", ["true", "1e999", '"not-a-date"'], ids=["bool", "infinite", "text"]
)
def test_a_signed_envelope_with_a_bad_expiry_is_refused_in_the_request_locale(
    expires_at: str,
) -> None:
    import base64
    import hashlib
    import hmac
    from types import SimpleNamespace

    from fastapi import HTTPException

    from app.api.users import _enforce_profile_cache_integrity

    signed = '{"version":1,"expiresAt":%s,"data":{}}' % (
        "Infinity" if expires_at == "1e999" else expires_at
    )
    digest = hmac.new(b"envelope-test-key", signed.encode(), hashlib.sha256).digest()
    envelope = f'{signed[:-1]},"signature":"{base64.b64encode(digest).decode()}"}}'
    request = SimpleNamespace(
        headers={"x-profile-cache-envelope": envelope, "Accept-Language": "ru"},
        query_params={},
        state=SimpleNamespace(
            active_session=SimpleNamespace(signing_key="envelope-test-key")
        ),
    )

    with pytest.raises(HTTPException) as exc_info:
        _enforce_profile_cache_integrity(request)

    assert exc_info.value.status_code == 400
    assert exc_info.value.detail == "Некорректный срок действия кэша профиля"
