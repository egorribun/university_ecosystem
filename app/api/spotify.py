from __future__ import annotations

import asyncio
import base64
import threading
import weakref
from datetime import UTC, datetime, timedelta
from typing import Any
from urllib.parse import urlencode
from uuid import uuid4

import httpx
import jwt
from dishka.integrations.fastapi import FromDishka, inject
from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from fastapi.responses import RedirectResponse
from redis.exceptions import RedisError
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError

from app.api.deps import get_current_user_from_dishka
from app.api.openapi_responses import (
    CSRF_REJECTED,
    UNAUTHENTICATED,
    ResponseDocs,
    combine,
)
from app.api.validation import (
    raise_http_error,
    raise_unauthorized,
    raise_validation_error,
)
from app.auth.revocation import get_revocation_redis_client
from app.core.circuit_breaker import (
    CircuitBreaker,
    CircuitBreakerConfig,
    CircuitBreakerOpenError,
)
from app.core.config import settings
from app.core.localization import resolve_locale, translate
from app.core.logging import get_logger
from app.core.protocols import AsyncDatabaseSession
from app.core.ratelimit import sensitive_route_limit
from app.models import SpotifyIntegration, User
from app.models.spotify import (
    SPOTIFY_DISPLAY_NAME_MAX_LENGTH,
    SPOTIFY_NAME_MAX_LENGTH,
    SPOTIFY_SCOPE_MAX_LENGTH,
    SPOTIFY_TRACK_ID_MAX_LENGTH,
    SPOTIFY_URL_MAX_LENGTH,
    SPOTIFY_USER_ID_MAX_LENGTH,
)
from app.schemas.integrations import is_spotify_image_url
from app.schemas.schemas import SpotifyAuthURL, SpotifyNowPlayingOut

logger = get_logger(__name__)

router = APIRouter(prefix="/spotify", tags=["spotify"])

# Circuit breaker for Spotify API with sensible defaults
_spotify_circuit_breaker = CircuitBreaker(
    "spotify_api",
    config=CircuitBreakerConfig(
        failure_threshold=5,
        recovery_timeout_seconds=30.0,
        success_threshold=2,
        excluded_exceptions=(HTTPException,),  # Don't count app-level errors
    ),
)

# PERF-002 (audit 2026-03-04): shared HTTP client across requests prevents
# per-request TCP handshake and TLS negotiation overhead.  HTTP/2 multiplexing
# allows multiple concurrent Spotify API calls over a single connection.
# PERF-W17-04 (Wave 17): Explicit pool limits prevent unbounded connections
# to Spotify API. httpx defaults to max_connections=100, which is excessive
# for a single third-party API and risks overwhelming Spotify's rate limits.
_spotify_http_client = httpx.AsyncClient(
    http2=True,
    timeout=httpx.Timeout(10.0, connect=5.0),
    limits=httpx.Limits(
        max_connections=20,
        max_keepalive_connections=10,
        keepalive_expiry=30,
    ),
)


def _mint_state_token(
    subject: str, *, session_id: str, nonce: str, expires_minutes: int
) -> str:
    """Mint a short-lived JWT state token for the Spotify OAuth round-trip.

    RZ-002 (audit 2026-03-04): uses a dedicated spotify_oauth_state_secret
    distinct from the main JWT signing key.  Prevents a confused-deputy attack
    where an externally-supplied state token (returned by Spotify callback) could
    be mistaken for or forged into a user access token.
    """
    now = datetime.now(UTC)
    payload = {
        "sub": subject,
        "sid": session_id,
        "iat": now,
        "nbf": now,
        "exp": now + timedelta(minutes=expires_minutes),
        "jti": nonce,
    }
    # P2-W5-18: No fallback to spotify_token_secret — using the wrong key would
    # allow a confused-deputy attack.  The model_validator in integrations.py
    # already rejects empty SPOTIFY_OAUTH_STATE_SECRET in production; here we
    # guard the dev/test path with an explicit early failure.
    state_secret = settings.spotify_oauth_state_secret
    if not state_secret:
        raise ValueError(
            "SPOTIFY_OAUTH_STATE_SECRET must be set before Spotify OAuth flows can be used."
        )
    return jwt.encode(payload, state_secret, algorithm="HS256")


async def _consume_oauth_state(
    state: str, *, request: Request, user: User, locale: str
) -> None:
    """Validate the initiating identity and atomically burn its one-time nonce."""
    state_secret = settings.spotify_oauth_state_secret
    if not state_secret:
        raise_http_error(503, "errors.spotify.misconfigured", locale)
    try:
        payload = jwt.decode(
            state,
            state_secret,
            algorithms=["HS256"],
            options={"require": ["sub", "sid", "jti", "exp", "iat", "nbf"]},
        )
    except jwt.PyJWTError:
        raise_validation_error("errors.spotify.invalid_state", locale)
    session = getattr(request.state, "active_session", None)
    nonce = payload.get("jti")
    if (
        session is None
        or payload.get("sub") != str(user.id)
        or payload.get("sid") != str(session.id)
        or not isinstance(nonce, str)
        or not nonce
    ):
        raise_validation_error("errors.spotify.invalid_state", locale)
    try:
        client = await get_revocation_redis_client()
        bound_identity = await client.getdel(f"oauth:spotify:{nonce}")
    except (RuntimeError, RedisError, OSError):
        raise_http_error(503, "errors.spotify.service_unavailable", locale)
    if isinstance(bound_identity, bytes):
        bound_identity = bound_identity.decode(errors="replace")
    if bound_identity != f"{user.id}:{session.id}":
        raise_validation_error("errors.spotify.invalid_state", locale)


def _now_utc() -> datetime:
    return datetime.now(UTC)


def _ensure_utc(dt: datetime | None) -> datetime | None:
    if dt is None:
        return None
    return dt.astimezone(UTC) if dt.tzinfo else dt.replace(tzinfo=UTC)


def _b64(s: str) -> str:
    return base64.b64encode(s.encode()).decode()


def _coerce_expires(value: int | str | None) -> int:
    try:
        seconds = int(value) if value is not None else 3600
    except (TypeError, ValueError):
        seconds = 3600
    # Spotify may technically return small values during testing; make sure
    # we always refresh slightly before the real expiry to avoid rapid loops.
    return max(seconds, 30)


def _cut(value: object, limit: int) -> str | None:
    """Cut Spotify display text to its column bound; anything else is not text."""
    return value[:limit] if isinstance(value, str) else None


def _exact(value: object, limit: int) -> str | None:
    """Keep an ID or URL only whole: a cut one would name a different object."""
    return value if isinstance(value, str) and len(value) <= limit else None


def _artist_names(artists: list[str]) -> str | None:
    """Join whole artist names with commas while they fit the column bound."""
    kept: list[str] = []
    length = 0
    for name in artists:
        needed = len(name) + (2 if kept else 0)
        if length + needed > SPOTIFY_NAME_MAX_LENGTH:
            break
        kept.append(name)
        length += needed
    if not kept and artists:
        return _cut(artists[0], SPOTIFY_NAME_MAX_LENGTH)
    return ", ".join(kept) or None


def _disconnect_user(
    user: User, *, clear_refresh: bool = False, clear_profile: bool = False
) -> None:
    if not user.spotify:
        return
    user.spotify.access_token = None
    if clear_refresh:
        user.spotify.refresh_token = None
        user.spotify.scope = None
    user.spotify.token_expires_at = None
    user.spotify.is_connected = False
    user.spotify.is_playing = False
    if clear_profile:
        user.spotify.display_name = None
        user.spotify.spotify_user_id = None


def _fallback_now_playing(user: User) -> SpotifyNowPlayingOut:
    if not user.spotify:
        return SpotifyNowPlayingOut(is_playing=False, fetched_at=_now_utc())

    artists: list[str] = []
    if user.spotify.last_artist_name:
        artists = [
            name.strip()
            for name in user.spotify.last_artist_name.split(",")
            if name.strip()
        ]

    has_payload = any(
        (
            user.spotify.last_track_id,
            user.spotify.last_track_name,
            artists,
        )
    )

    if not has_payload:
        return SpotifyNowPlayingOut(is_playing=False, fetched_at=_now_utc())

    return SpotifyNowPlayingOut(
        is_playing=False,
        progress_ms=None,
        duration_ms=None,
        track_id=user.spotify.last_track_id,
        track_name=user.spotify.last_track_name,
        artists=artists,
        album_name=user.spotify.last_album_name,
        album_image_url=user.spotify.last_album_image_url,
        track_url=user.spotify.last_track_url,
        preview_url=None,
        fetched_at=_now_utc(),
    )


async def _save_tokens(
    db: AsyncDatabaseSession,
    user: User,
    access: str,
    refresh: str | None,
    scope: str | None,
    expires_in: int | str | None,
    *,
    commit: bool = True,
) -> None:
    if not user.spotify:
        user.spotify = SpotifyIntegration(user_id=user.id)

    user.spotify.access_token = access or None
    if refresh is not None:
        user.spotify.refresh_token = refresh or None
    seconds = _coerce_expires(expires_in)
    # Refresh a little earlier to compensate for latency and clock skew.
    user.spotify.token_expires_at = _now_utc() + timedelta(seconds=seconds - 10)
    user.spotify.scope = scope or ""
    user.spotify.is_connected = True
    if commit:
        await db.commit()
    # The session factory keeps ``expire_on_commit=False`` and all values above
    # are already assigned to the managed ORM instance. A full User refresh
    # here re-loads the auth relationship graph on every token refresh and can
    # turn the Spotify GET hot path into an avoidable N+1-style query burst.


_refresh_locks_guard = threading.Lock()
_refresh_locks: weakref.WeakKeyDictionary[
    asyncio.AbstractEventLoop,
    weakref.WeakValueDictionary[str, asyncio.Lock],
] = weakref.WeakKeyDictionary()


def _get_user_refresh_lock(user_id: Any) -> asyncio.Lock:
    loop = asyncio.get_running_loop()
    key = str(user_id)
    with _refresh_locks_guard:
        per_loop = _refresh_locks.get(loop)
        if per_loop is None:
            per_loop = weakref.WeakValueDictionary()
            _refresh_locks[loop] = per_loop
        lock: asyncio.Lock | None = per_loop.get(key)
        if lock is None:
            lock = asyncio.Lock()
            per_loop[key] = lock
        return lock


def _parse_token_response(r: httpx.Response, locale: str) -> tuple[dict[str, Any], str]:
    try:
        data = r.json()
    except ValueError:
        data = None
    if not isinstance(data, dict):
        raise_http_error(503, "errors.spotify.service_unavailable", locale)
    access_token = data.get("access_token")
    if not isinstance(access_token, str) or not access_token.strip():
        raise_http_error(503, "errors.spotify.service_unavailable", locale)
    scope = data.get("scope")
    if isinstance(scope, str) and len(scope) > SPOTIFY_SCOPE_MAX_LENGTH:
        # A truncated scope would read as a downgrade and disconnect the user.
        raise_http_error(503, "errors.spotify.service_unavailable", locale)
    return data, access_token


def _sync_spotify_fields(target: Any, source: SpotifyIntegration) -> None:
    target.access_token = source.access_token
    target.refresh_token = source.refresh_token
    target.token_expires_at = source.token_expires_at
    target.scope = source.scope
    target.is_connected = source.is_connected


async def _ensure_access_token(
    db: AsyncDatabaseSession, user: User, *, locale: str | None = None
) -> str | None:
    """Return a usable Spotify access token, refreshing it when possible.

    Previously we returned ``None`` when ``spotify_access_token`` was empty,
    even if a refresh token was still stored. After the backend was restarted,
    some users ended up in that exact state and the frontend kept showing the
    stale fallback data until they manually reconnected the integration. To
    avoid forcing a re-link, we now treat a missing access token the same way
    as an expired one and trigger the refresh flow when a refresh token exists.
    """

    now = _now_utc()
    if not user.spotify:
        return None
    token = user.spotify.access_token or None
    exp = _ensure_utc(user.spotify.token_expires_at)
    if token and exp and exp > now:
        return str(token)
    if (
        not (user.spotify.refresh_token or None)
        and not token
        and not user.spotify.is_connected
    ):
        # The user never connected Spotify or already disconnected it;
        # returning ``None`` allows the caller to fall back gracefully.
        return None

    lock = _get_user_refresh_lock(user.id)
    was_contended = lock.locked()
    async with lock:
        now = _now_utc()
        token = user.spotify.access_token or None
        exp = _ensure_utc(user.spotify.token_expires_at)
        if token and exp and exp > now:
            return str(token)
        if was_contended:
            # ``user.spotify`` is identity-mapped in this session; refresh it
            # from the row the lock holder committed instead of reusing it.
            latest = await db.scalar(
                select(SpotifyIntegration)
                .where(SpotifyIntegration.user_id == user.id)
                .execution_options(populate_existing=True)
            )
            if isinstance(latest, SpotifyIntegration):
                _sync_spotify_fields(user.spotify, latest)
                token = user.spotify.access_token or None
                exp = _ensure_utc(user.spotify.token_expires_at)
                if token and exp and exp > now:
                    return str(token)
        refresh_token = user.spotify.refresh_token or None
        if not refresh_token:
            if not token and not user.spotify.is_connected:
                return None
            _disconnect_user(user, clear_refresh=True)
            await db.commit()
            raise_unauthorized(locale or "en", "errors.spotify.reconnect_required")
        try:
            async with _spotify_circuit_breaker:
                # TD-W16-07: Reuse module-level HTTP/2 client instead of per-request creation.
                r = await _spotify_http_client.post(
                    "https://accounts.spotify.com/api/token",
                    data={
                        "grant_type": "refresh_token",
                        "refresh_token": refresh_token,
                    },
                    headers={
                        "Authorization": "Basic "
                        + _b64(
                            f"{settings.spotify_client_id}:{settings.spotify_client_secret}"
                        )
                    },
                )
        except CircuitBreakerOpenError as exc:
            logger.warning(
                "Spotify circuit breaker open, using fallback",
                extra={"remaining_seconds": exc.remaining_seconds},
            )
            return None
        except httpx.TransportError:
            # Preserve stored credentials and let the caller use cached playback.
            return None
        if r.status_code == 429:
            try:
                retry_after = max(1, int(float(r.headers.get("Retry-After", "5"))))
            except (TypeError, ValueError, OverflowError):
                retry_after = 5
            raise HTTPException(
                status_code=429,
                detail=translate("errors.spotify.rate_limited", locale=locale or "en"),
                headers={"Retry-After": str(retry_after)},
            )
        if r.status_code != 200:
            # Spotify identifies expired/revoked refresh tokens with invalid_grant.
            # Other failures (including invalid_client) do not revoke user consent.
            # https://developer.spotify.com/documentation/web-api/tutorials/refreshing-tokens
            if r.status_code in {400, 401}:
                try:
                    error = r.json()
                except ValueError:
                    error = None
                if isinstance(error, dict) and error.get("error") == "invalid_grant":
                    latest = await db.scalar(
                        select(SpotifyIntegration)
                        .where(SpotifyIntegration.user_id == user.id)
                        .execution_options(populate_existing=True)
                    )
                    if (
                        isinstance(latest, SpotifyIntegration)
                        and latest.refresh_token
                        and latest.refresh_token != refresh_token
                    ):
                        _sync_spotify_fields(user.spotify, latest)
                        if latest.access_token:
                            return str(latest.access_token)
                    _disconnect_user(user, clear_refresh=True)
                    await db.commit()
                    raise_unauthorized(
                        locale or "en", "errors.spotify.reconnect_required"
                    )
            raise_http_error(503, "errors.spotify.service_unavailable", locale or "en")
        data, access_token = _parse_token_response(r, locale or "en")

        # TD-W5-06: Detect scope downgrade — Spotify may return a reduced scope when
        # the user revoked individual permissions in their Spotify account settings.
        # If any previously-granted scope is missing, disconnect to force re-auth so
        # the user knows their integration lost capabilities (vs silent 403 on next call).
        new_scope_str: str = data.get("scope") or ""
        old_scope_str: str = user.spotify.scope or ""
        if old_scope_str:
            old_scope_set = set(old_scope_str.split())
            new_scope_set = set(new_scope_str.split())
            missing_scope_count = len(old_scope_set - new_scope_set)
            if missing_scope_count:
                logger.warning(
                    "Spotify token refresh returned downgraded scope — disconnecting integration",
                    missing_scope_count=missing_scope_count,
                )
                _disconnect_user(user, clear_refresh=True)
                await db.commit()
                raise_unauthorized(locale or "en", "errors.spotify.scope_downgraded")

        await _save_tokens(
            db,
            user,
            access_token,
            data.get("refresh_token"),
            new_scope_str,
            data.get("expires_in"),
        )
        return str(user.spotify.access_token) if user.spotify.access_token else None


# Token refresh in _ensure_access_token: Spotify throttling is relayed with its
# Retry-After, and other non-revoking refresh failures report the upstream outage.
_SPOTIFY_REFRESH_FAILURES: ResponseDocs = {
    429: {
        "description": "Spotify rate-limited the token refresh; retry after the "
        "Retry-After interval"
    },
    503: {"description": "Spotify could not refresh the access token"},
}


@router.get(
    "/auth-url",
    response_model=SpotifyAuthURL,
    responses=UNAUTHENTICATED,
    dependencies=[Depends(sensitive_route_limit())],
)
async def spotify_auth_url(
    request: Request,
    user: User = Depends(get_current_user_from_dishka),
) -> SpotifyAuthURL | dict[str, str]:
    locale = resolve_locale(request=request, user=user)
    session = getattr(request.state, "active_session", None)
    if session is None:
        raise_unauthorized(locale)
    if not settings.spotify_oauth_state_secret:
        raise_http_error(503, "errors.spotify.misconfigured", locale)
    nonce = str(uuid4())
    state_token = _mint_state_token(
        str(user.id), session_id=str(session.id), nonce=nonce, expires_minutes=10
    )
    try:
        client = await get_revocation_redis_client()
        stored = await client.set(
            f"oauth:spotify:{nonce}", f"{user.id}:{session.id}", ex=600, nx=True
        )
    except (RuntimeError, RedisError, OSError):
        raise_http_error(503, "errors.spotify.service_unavailable", locale)
    if not stored:
        raise_http_error(503, "errors.spotify.service_unavailable", locale)
    params = {
        "client_id": settings.spotify_client_id,
        "response_type": "code",
        "redirect_uri": settings.spotify_redirect_uri,
        "scope": settings.spotify_scopes,
        "state": state_token,
        "show_dialog": "false",
    }
    url = "https://accounts.spotify.com/authorize?" + urlencode(params)
    return {"url": url}


@router.get(
    "/callback",
    responses={
        503: {"description": "Service Unavailable"},
        400: {"description": "Bad Request"},
    },
    response_model=None,
)
@inject
async def spotify_callback(
    request: Request,
    db: FromDishka[AsyncDatabaseSession],
    code: str = Query(...),
    state: str = Query(...),
    user: User = Depends(get_current_user_from_dishka),
) -> RedirectResponse:
    locale = resolve_locale(request=request, user=user)
    callback_user_id = user.id
    await _consume_oauth_state(state, request=request, user=user, locale=locale)
    try:
        async with _spotify_circuit_breaker:
            # TD-W16-07: Reuse module-level HTTP/2 client.
            r = await _spotify_http_client.post(
                "https://accounts.spotify.com/api/token",
                data={
                    "grant_type": "authorization_code",
                    "code": code,
                    "redirect_uri": settings.spotify_redirect_uri,
                },
                headers={
                    "Authorization": "Basic "
                    + _b64(
                        f"{settings.spotify_client_id}:{settings.spotify_client_secret}"
                    )
                },
            )
    except (CircuitBreakerOpenError, httpx.TransportError):
        raise_http_error(503, "errors.spotify.service_unavailable", locale)
    if r.status_code != 200:
        raise_validation_error("errors.spotify.token_exchange_failed", locale)
    data, access_token = _parse_token_response(r, locale)
    created_integration = user.spotify is None
    await _save_tokens(
        db,
        user,
        access_token,
        data.get("refresh_token"),
        data.get("scope"),
        data.get("expires_in"),
        commit=False,
    )
    me: httpx.Response | None = None
    spotify_user_id: str | None = None
    display_name: str | None = None
    try:
        try:
            async with _spotify_circuit_breaker:
                # TD-W16-07: Reuse module-level HTTP/2 client.
                me = await _spotify_http_client.get(
                    "https://api.spotify.com/v1/me",
                    headers={"Authorization": f"Bearer {user.spotify.access_token}"},
                )
        except CircuitBreakerOpenError:
            me = None
        if me is not None and me.status_code == 200:
            info = me.json()
            if isinstance(info, dict):
                spotify_user_id = (
                    _exact(info.get("id"), SPOTIFY_USER_ID_MAX_LENGTH) or None
                )
                display_name = (
                    _cut(info.get("display_name"), SPOTIFY_DISPLAY_NAME_MAX_LENGTH)
                    or None
                )
    except asyncio.CancelledError:
        # Tokens were committed before this optional profile lookup in the
        # previous callback flow; retain that behavior while propagating cancel.
        await db.commit()
        raise
    except Exception:  # RZ-22-01-JUSTIFIED: preserve tokens, then re-raise.
        await db.commit()
        raise

    if me is not None and me.status_code == 200:
        user.spotify.spotify_user_id = spotify_user_id
        user.spotify.display_name = display_name
    try:
        # Commit the exchange token and Spotify identity as one unit. The
        # unique spotify_user_id constraint is the final authority under races.
        await db.commit()
    except IntegrityError:
        await db.rollback()
        if spotify_user_id:
            owner_user_id = await db.scalar(
                select(SpotifyIntegration.user_id).where(
                    SpotifyIntegration.spotify_user_id == spotify_user_id
                )
            )
            if owner_user_id is not None and owner_user_id != callback_user_id:
                frontend_base = settings.frontend_origin.rstrip("/")
                target = f"{frontend_base}/profile?spotify=error"
                return RedirectResponse(target, status_code=302)
        if created_integration:
            existing = await db.scalar(
                select(SpotifyIntegration).where(
                    SpotifyIntegration.user_id == callback_user_id
                )
            )
            if existing is not None:
                user.spotify = existing
                await _save_tokens(
                    db,
                    user,
                    access_token,
                    data.get("refresh_token"),
                    data.get("scope"),
                    data.get("expires_in"),
                    commit=False,
                )
                if me is not None and me.status_code == 200:
                    existing.spotify_user_id = spotify_user_id
                    existing.display_name = display_name
                await db.commit()
                frontend_base = settings.frontend_origin.rstrip("/")
                target = f"{frontend_base}/profile?spotify=connected"
                return RedirectResponse(target, status_code=302)
        raise

    # Redirect to the frontend, not the backend
    frontend_base = settings.frontend_origin.rstrip("/")
    target = f"{frontend_base}/profile?spotify=connected"
    return RedirectResponse(target, status_code=302)


@router.get(
    "/now-playing",
    response_model=SpotifyNowPlayingOut,
    responses=combine(UNAUTHENTICATED, _SPOTIFY_REFRESH_FAILURES),
)
@inject
async def now_playing(
    request: Request,
    db: FromDishka[AsyncDatabaseSession],
    user: User = Depends(get_current_user_from_dishka),
) -> SpotifyNowPlayingOut | Response:
    locale = resolve_locale(request=request, user=user)

    def _as_response(data: SpotifyNowPlayingOut) -> SpotifyNowPlayingOut | Response:
        if data.track_id or data.track_name or data.artists:
            return data
        return Response(status_code=204)

    async def _request(access_token: str) -> httpx.Response | None:
        response: httpx.Response | None = None
        try:
            async with _spotify_circuit_breaker:
                # TD-W16-07: Reuse module-level HTTP/2 client.
                response = await _spotify_http_client.get(
                    "https://api.spotify.com/v1/me/player/currently-playing",
                    headers={"Authorization": f"Bearer {access_token}"},
                )
        except (CircuitBreakerOpenError, httpx.TransportError):
            return None
        return response

    token = await _ensure_access_token(db, user, locale=locale)
    if not token:
        return _as_response(_fallback_now_playing(user))

    r = await _request(token)
    if r is None:
        # An open breaker or transport failure retains the last known track.
        return _as_response(_fallback_now_playing(user))
    if r.status_code == 401:
        # Access tokens occasionally expire slightly earlier than advertised or
        # get invalidated server-side. Instead of forcing the user to reconnect
        # immediately, attempt a single refresh and retry before giving up.
        user.spotify.access_token = None
        user.spotify.token_expires_at = _now_utc() - timedelta(seconds=30)
        try:
            refreshed = await _ensure_access_token(db, user, locale=locale)
        except HTTPException:
            # ``_ensure_access_token`` already disconnected the user and raised
            # an appropriate error; propagate it unchanged.
            raise
        if not refreshed:
            return _as_response(_fallback_now_playing(user))
        r = await _request(refreshed)
        if r is None:
            return _as_response(_fallback_now_playing(user))
        if r.status_code == 401:
            _disconnect_user(user, clear_refresh=True)
            await db.commit()
            raise_unauthorized(locale or "en", "errors.spotify.reconnect_required")
    if r.status_code == 204:
        user.spotify.is_playing = False
        user.spotify.last_checked_at = _now_utc()
        await db.commit()
        return Response(status_code=204)
    if r.status_code == 401:
        _disconnect_user(user, clear_refresh=True)
        await db.commit()
        raise_unauthorized(locale or "en", "errors.spotify.reconnect_required")
    if r.status_code == 429:
        retry_after_header = r.headers.get("Retry-After")
        try:
            retry_after = (
                max(1, int(float(retry_after_header))) if retry_after_header else 5
            )
        except (TypeError, ValueError):
            retry_after = 5
        user.spotify.last_checked_at = _now_utc()
        await db.commit()
        raise HTTPException(
            status_code=429,
            detail=translate("errors.spotify.rate_limited", locale=locale),
            headers={"Retry-After": str(retry_after)},
        )
    if r.status_code != 200:
        return _as_response(_fallback_now_playing(user))
    try:
        j = r.json()
    except ValueError:
        return _as_response(_fallback_now_playing(user))
    if not isinstance(j, dict):
        return _as_response(_fallback_now_playing(user))
    raw_item = j.get("item")
    item: dict[str, Any] = raw_item if isinstance(raw_item, dict) else {}
    raw_artists = item.get("artists")
    artists = [
        str(a["name"])
        for a in (raw_artists if isinstance(raw_artists, list) else [])
        if isinstance(a, dict) and a.get("name")
    ]
    raw_album = item.get("album")
    album: dict[str, Any] = raw_album if isinstance(raw_album, dict) else {}
    raw_images = album.get("images")
    images = raw_images if isinstance(raw_images, list) else []
    img = next(
        (
            image["url"]
            for image in images
            if isinstance(image, dict) and is_spotify_image_url(image.get("url"))
        ),
        None,
    )
    raw_ext_urls = item.get("external_urls")
    url = _exact(
        raw_ext_urls.get("spotify") if isinstance(raw_ext_urls, dict) else None,
        SPOTIFY_URL_MAX_LENGTH,
    )
    preview = item.get("preview_url")
    # The row and the response carry the same fitted values.
    track_id = _exact(item.get("id"), SPOTIFY_TRACK_ID_MAX_LENGTH)
    track_name = _cut(item.get("name"), SPOTIFY_NAME_MAX_LENGTH)
    album_name = _cut(album.get("name"), SPOTIFY_NAME_MAX_LENGTH)
    user.spotify.is_playing = bool(j.get("is_playing"))
    user.spotify.last_checked_at = _now_utc()
    user.spotify.last_track_id = track_id
    user.spotify.last_track_name = track_name
    user.spotify.last_artist_name = _artist_names(artists)
    user.spotify.last_album_name = album_name
    user.spotify.last_track_url = url
    user.spotify.last_album_image_url = img
    await db.commit()
    return SpotifyNowPlayingOut(
        is_playing=bool(j.get("is_playing")),
        progress_ms=j.get("progress_ms"),
        duration_ms=(item.get("duration_ms") if item else None),
        track_id=track_id,
        track_name=track_name,
        artists=artists,
        album_name=album_name,
        album_image_url=img,
        track_url=url,
        preview_url=preview,
        fetched_at=_now_utc(),
    )


@router.post("/disconnect", responses=combine(UNAUTHENTICATED, CSRF_REJECTED))
@inject
async def disconnect(
    db: FromDishka[AsyncDatabaseSession],
    user: User = Depends(get_current_user_from_dishka),
) -> dict[str, bool]:
    _disconnect_user(user, clear_refresh=True, clear_profile=True)
    await db.commit()
    return {"ok": True}


@router.get("/playlists", responses=combine(UNAUTHENTICATED, _SPOTIFY_REFRESH_FAILURES))
@inject
async def list_playlists(
    request: Request,
    db: FromDishka[AsyncDatabaseSession],
    user: User = Depends(get_current_user_from_dishka),
) -> Any:
    locale = resolve_locale(request=request, user=user)
    token = await _ensure_access_token(db, user, locale=locale)
    if not token:
        raise_unauthorized(locale, "errors.spotify.reconnect_required")

    async def _fetch_playlists(access_token: str) -> httpx.Response:
        try:
            async with _spotify_circuit_breaker:
                return await _spotify_http_client.get(
                    "https://api.spotify.com/v1/me/playlists",
                    headers={"Authorization": f"Bearer {access_token}"},
                )
        except (CircuitBreakerOpenError, httpx.TransportError):
            raise_http_error(503, "errors.spotify.service_unavailable", locale)

    r = await _fetch_playlists(token)
    if r.status_code == 401 and user.spotify is not None:
        user.spotify.access_token = None
        user.spotify.token_expires_at = _now_utc() - timedelta(seconds=30)
        refreshed = await _ensure_access_token(db, user, locale=locale)
        if not refreshed:
            raise_unauthorized(locale, "errors.spotify.reconnect_required")
        r = await _fetch_playlists(refreshed)
        if r.status_code == 401:
            _disconnect_user(user, clear_refresh=True)
            await db.commit()
            raise_unauthorized(locale, "errors.spotify.reconnect_required")
    if r.status_code == 429:
        retry_after_header = r.headers.get("Retry-After")
        try:
            retry_after = (
                max(1, int(float(retry_after_header))) if retry_after_header else 5
            )
        except (TypeError, ValueError):
            retry_after = 5
        raise HTTPException(
            status_code=429,
            detail=translate("errors.spotify.rate_limited", locale=locale),
            headers={"Retry-After": str(retry_after)},
        )
    if r.status_code != 200:
        raise_http_error(r.status_code, "errors.spotify.api_error", locale)
    try:
        return r.json()
    except ValueError:
        raise HTTPException(
            status_code=502,
            detail=translate(
                "errors.spotify.api_error", locale=locale, status_code=502
            ),
        ) from None
