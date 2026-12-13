import uuid
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from fastapi import HTTPException
from httpx import Response

from app.api import spotify as spotify_api
from app.api.spotify import (
    _disconnect_user,
    _ensure_access_token,
    disconnect,
    list_playlists,
    now_playing,
    spotify_auth_url,
    spotify_callback,
)
from app.models import SpotifyIntegration, User
from app.models.spotify import (
    SPOTIFY_DISPLAY_NAME_MAX_LENGTH,
    SPOTIFY_NAME_MAX_LENGTH,
    SPOTIFY_SCOPE_MAX_LENGTH,
    SPOTIFY_TRACK_ID_MAX_LENGTH,
    SPOTIFY_URL_MAX_LENGTH,
    SPOTIFY_USER_ID_MAX_LENGTH,
)
from tests.conftest import call_injected


@pytest.fixture
def mock_db():
    db = AsyncMock()
    # Mock commit and other sync-like async methods if needed
    db.commit = AsyncMock()
    db.refresh = AsyncMock()
    db.get = AsyncMock()
    return db


@pytest.fixture
def mock_user():
    user = MagicMock(spec=User)
    user.id = uuid.uuid4()
    user.spotify = MagicMock(spec=SpotifyIntegration)
    user.spotify.access_token = "old_token"
    user.spotify.refresh_token = "refresh_token"
    user.spotify.token_expires_at = None
    user.spotify.is_connected = True
    user.spotify.last_artist_name = "Artist1, Artist2"
    user.spotify.last_track_id = "t1"
    return user


@pytest.fixture
def mock_request():
    req = MagicMock()
    req.state.user = None
    req.headers.get.return_value = "ru"
    return req


@pytest.mark.asyncio
async def test_auth_url(mock_user, mock_request):
    with patch("app.api.spotify._mint_state_token") as mock_create_token:
        mock_create_token.return_value = "state_token"
        response = await spotify_auth_url(request=mock_request, user=mock_user)
        assert "url" in response
        assert "state=state_token" in response["url"]


@pytest.mark.asyncio
async def test_spotify_callback_success(mock_db, mock_request, mock_user, monkeypatch):
    """Test Spotify OAuth callback flow with mocked settings.

    Pydantic v2 BaseSettings singleton resists attribute mutation, so we
    replace the entire `settings` reference in the spotify module.
    """

    from app.core.config import settings

    # Build a proxy that delegates everything to the real settings but
    # overrides the four Spotify fields.
    overrides = {
        "spotify_oauth_state_secret": "test-state-secret",  # pragma: allowlist secret
        "spotify_client_id": "test-client-id",
        "spotify_client_secret": "test-client-secret",  # pragma: allowlist secret
        "spotify_redirect_uri": "http://localhost:8000/spotify/callback",
    }

    class _SettingsProxy:
        def __getattr__(self, name):
            if name in overrides:
                return overrides[name]
            return getattr(settings, name)

    monkeypatch.setattr("app.api.spotify.settings", _SettingsProxy())
    await _run_spotify_callback_success(mock_db, mock_request, mock_user)
    assert mock_user.spotify.spotify_user_id == "spotify_user"


async def _run_spotify_callback_success(
    mock_db,
    mock_request,
    mock_user,
    profile=None,
    scope="read",
):
    with (
        patch("app.api.spotify._consume_oauth_state", new_callable=AsyncMock),
        patch.object(
            spotify_api._spotify_http_client, "post", new_callable=AsyncMock
        ) as mock_post,
        patch.object(
            spotify_api._spotify_http_client, "get", new_callable=AsyncMock
        ) as mock_get,
    ):
        mock_db.get.return_value = mock_user

        mock_post.return_value = Response(
            200,
            json={
                "access_token": "new_access",
                "refresh_token": "new_refresh",
                "expires_in": 3600,
                "scope": scope,
            },
        )

        mock_get.return_value = Response(
            200,
            json=profile or {"id": "spotify_user", "display_name": "Spotify User"},
        )

        response = await call_injected(
            spotify_callback,
            mock_request,
            user=mock_user,
            code="code",
            state="state",
            provides={"AsyncDatabaseSession": mock_db},
        )

        assert response.status_code == 302
        assert "spotify=connected" in response.headers["location"]
        return response


@pytest.mark.asyncio
async def test_now_playing_success(mock_db, mock_request, mock_user):
    with (
        patch(
            "app.api.spotify._ensure_access_token", new_callable=AsyncMock
        ) as mock_ensure,
        patch.object(
            spotify_api._spotify_http_client, "get", new_callable=AsyncMock
        ) as mock_get,
    ):
        mock_ensure.return_value = "valid_token"

        mock_get.return_value = Response(
            200,
            json={
                "is_playing": True,
                "item": {
                    "id": "track_id",
                    "name": "Track Name",
                    "artists": [{"name": "Artist"}],
                    "album": {"name": "Album", "images": [{"url": "img.jpg"}]},
                    "external_urls": {"spotify": "url"},
                    "preview_url": "preview",
                },
                "progress_ms": 1000,
            },
        )

        result = await call_injected(
            now_playing,
            mock_request,
            user=mock_user,
            provides={"AsyncDatabaseSession": mock_db},
        )

        assert result.is_playing is True
        assert result.track_name == "Track Name"


@pytest.mark.asyncio
async def test_list_playlists(mock_db, mock_request, mock_user):
    with (
        patch(
            "app.api.spotify._ensure_access_token", new_callable=AsyncMock
        ) as mock_ensure,
        patch.object(
            spotify_api._spotify_http_client, "get", new_callable=AsyncMock
        ) as mock_get,
    ):
        mock_ensure.return_value = "valid_token"
        mock_get.return_value = Response(200, json={"items": []})

        result = await call_injected(
            list_playlists,
            mock_request,
            user=mock_user,
            provides={"AsyncDatabaseSession": mock_db},
        )
        assert result == {"items": []}


@pytest.mark.asyncio
async def test_ensure_access_token_expired_refresh_fail(mock_db, mock_user):
    from datetime import UTC, datetime, timedelta

    mock_user.spotify.token_expires_at = datetime.now(UTC) - timedelta(hours=1)

    with patch.object(
        spotify_api._spotify_http_client, "post", new_callable=AsyncMock
    ) as mock_post:
        mock_post.return_value = Response(401, json={"error": "invalid_grant"})

        with pytest.raises(HTTPException) as exc:
            await _ensure_access_token(mock_db, mock_user)
        assert exc.value.status_code == 401


@pytest.mark.asyncio
async def test_now_playing_rate_limited(mock_db, mock_request, mock_user):
    with (
        patch(
            "app.api.spotify._ensure_access_token", new_callable=AsyncMock
        ) as mock_ensure,
        patch.object(
            spotify_api._spotify_http_client, "get", new_callable=AsyncMock
        ) as mock_get,
    ):
        mock_ensure.return_value = "token"
        mock_get.return_value = Response(429, headers={"Retry-After": "10"})

        with pytest.raises(HTTPException) as exc:
            await call_injected(
                now_playing,
                mock_request,
                user=mock_user,
                provides={"AsyncDatabaseSession": mock_db},
            )
        assert exc.value.status_code == 429


@pytest.mark.asyncio
async def test_disconnect_full(mock_db, mock_user):
    result = await call_injected(
        disconnect, user=mock_user, provides={"AsyncDatabaseSession": mock_db}
    )
    assert result == {"ok": True}
    assert mock_user.spotify.is_connected is False
    assert mock_user.spotify.access_token is None


def test_disconnect_user_helper():
    user = MagicMock()
    user.spotify = MagicMock()
    _disconnect_user(user, clear_refresh=True, clear_profile=True)
    assert user.spotify.access_token is None
    assert user.spotify.refresh_token is None
    assert user.spotify.display_name is None


def _configured_spotify_settings(monkeypatch):
    """Swap the module's settings for a proxy that supplies the OAuth client."""
    from app.core.config import settings

    names = (
        "spotify_oauth_state_secret",
        "spotify_client_id",
        "spotify_client_secret",
    )
    overrides = {name: f"test-{name}" for name in names}
    overrides["spotify_redirect_uri"] = "http://localhost:8000/spotify/callback"

    class _SettingsProxy:
        def __getattr__(self, name):
            if name in overrides:
                return overrides[name]
            return getattr(settings, name)

    monkeypatch.setattr("app.api.spotify.settings", _SettingsProxy())


@pytest.mark.asyncio
async def test_spotify_callback_fits_the_profile_to_the_column_bounds(
    mock_db, mock_request, mock_user, monkeypatch
):
    _configured_spotify_settings(monkeypatch)
    long_name = "n" * (SPOTIFY_DISPLAY_NAME_MAX_LENGTH + 40)

    await _run_spotify_callback_success(
        mock_db,
        mock_request,
        mock_user,
        profile={
            "id": "u" * (SPOTIFY_USER_ID_MAX_LENGTH + 1),
            "display_name": long_name,
        },
    )

    # An identifier is never cut: a shortened one would name another account.
    assert mock_user.spotify.spotify_user_id is None
    assert mock_user.spotify.display_name == "n" * SPOTIFY_DISPLAY_NAME_MAX_LENGTH


@pytest.mark.asyncio
async def test_spotify_callback_keeps_an_identifier_that_fits(
    mock_db, mock_request, mock_user, monkeypatch
):
    _configured_spotify_settings(monkeypatch)
    user_id = "u" * SPOTIFY_USER_ID_MAX_LENGTH

    await _run_spotify_callback_success(
        mock_db,
        mock_request,
        mock_user,
        profile={"id": user_id, "display_name": ""},
    )

    assert mock_user.spotify.spotify_user_id == user_id
    assert mock_user.spotify.display_name is None


def test_token_response_with_an_oversized_scope_is_refused():
    fits = Response(
        200, json={"access_token": "token", "scope": "s" * SPOTIFY_SCOPE_MAX_LENGTH}
    )
    data, token = spotify_api._parse_token_response(fits, "en")
    assert token == "token"
    assert len(data["scope"]) == SPOTIFY_SCOPE_MAX_LENGTH

    too_long = Response(
        200,
        json={"access_token": "token", "scope": "s" * (SPOTIFY_SCOPE_MAX_LENGTH + 1)},
    )
    with pytest.raises(HTTPException) as refusal:
        spotify_api._parse_token_response(too_long, "en")
    assert refusal.value.status_code == 503

    without_scope = Response(200, json={"access_token": "token"})
    assert spotify_api._parse_token_response(without_scope, "en")[1] == "token"


def test_text_helpers_cut_text_and_keep_identifiers_whole():
    assert spotify_api._cut("abcdef", 3) == "abc"
    assert spotify_api._cut("ab", 3) == "ab"
    assert spotify_api._cut(None, 3) is None
    assert spotify_api._cut(7, 3) is None
    assert spotify_api._exact("abc", 3) == "abc"
    assert spotify_api._exact("abcd", 3) is None
    assert spotify_api._exact(None, 3) is None


def test_artist_names_keep_whole_names_within_the_bound():
    limit = SPOTIFY_NAME_MAX_LENGTH
    assert spotify_api._artist_names([]) is None
    assert spotify_api._artist_names(["A", "B"]) == "A, B"

    first = "a" * (limit - 3)
    assert spotify_api._artist_names([first, "bb", "cc"]) == first
    exact = "a" * (limit - 4)
    assert spotify_api._artist_names([exact, "bb"]) == f"{exact}, bb"
    assert spotify_api._artist_names(["a" * (limit + 10), "b"]) == "a" * limit


@pytest.mark.asyncio
async def test_now_playing_stores_and_returns_the_same_fitted_values(
    mock_db, mock_request, mock_user
):
    track = {
        "id": "i" * (SPOTIFY_TRACK_ID_MAX_LENGTH + 1),
        "name": "t" * (SPOTIFY_NAME_MAX_LENGTH + 9),
        "artists": [{"name": "First"}, {"name": "x" * SPOTIFY_NAME_MAX_LENGTH}],
        "album": {"name": "b" * (SPOTIFY_NAME_MAX_LENGTH + 9), "images": []},
        "external_urls": {"spotify": "u" * (SPOTIFY_URL_MAX_LENGTH + 1)},
    }
    with (
        patch(
            "app.api.spotify._ensure_access_token", new_callable=AsyncMock
        ) as mock_ensure,
        patch.object(
            spotify_api._spotify_http_client, "get", new_callable=AsyncMock
        ) as mock_get,
    ):
        mock_ensure.return_value = "valid_token"
        mock_get.return_value = Response(200, json={"is_playing": True, "item": track})

        result = await call_injected(
            now_playing,
            mock_request,
            user=mock_user,
            provides={"AsyncDatabaseSession": mock_db},
        )

    row = mock_user.spotify
    assert row.last_track_id is None and result.track_id is None
    assert row.last_track_name == "t" * SPOTIFY_NAME_MAX_LENGTH
    assert result.track_name == row.last_track_name
    assert row.last_album_name == "b" * SPOTIFY_NAME_MAX_LENGTH
    assert result.album_name == row.last_album_name
    assert row.last_artist_name == "First"
    assert row.last_track_url is None and result.track_url is None


@pytest.mark.asyncio
async def test_now_playing_keeps_values_that_fit(mock_db, mock_request, mock_user):
    track = {
        "id": "i" * SPOTIFY_TRACK_ID_MAX_LENGTH,
        "name": "Track",
        "artists": [{"name": "A"}, {"name": "B"}],
        "album": {"name": "Album", "images": []},
        "external_urls": {"spotify": "https://open.spotify.com/track/x"},
    }
    with (
        patch(
            "app.api.spotify._ensure_access_token", new_callable=AsyncMock
        ) as mock_ensure,
        patch.object(
            spotify_api._spotify_http_client, "get", new_callable=AsyncMock
        ) as mock_get,
    ):
        mock_ensure.return_value = "valid_token"
        mock_get.return_value = Response(200, json={"is_playing": True, "item": track})

        result = await call_injected(
            now_playing,
            mock_request,
            user=mock_user,
            provides={"AsyncDatabaseSession": mock_db},
        )

    assert mock_user.spotify.last_track_id == "i" * SPOTIFY_TRACK_ID_MAX_LENGTH
    assert mock_user.spotify.last_artist_name == "A, B"
    assert result.track_url == "https://open.spotify.com/track/x"
