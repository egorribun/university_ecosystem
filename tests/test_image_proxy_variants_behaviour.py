"""Behaviour checks for image proxy source fallbacks, pixel limits, and cache writes."""

import base64
import io
import json
from unittest.mock import AsyncMock, patch

import pytest
from PIL import Image
from redis.exceptions import ConnectionError as RedisConnectionError
from redis.exceptions import RedisError

from app.services import image_proxy
from app.services.image_proxy import get_transformed_image
from app.services.storage import StorageBackend
from app.utils.images import ImagePixelLimitError
from tests.helpers.log_events import captured_log_events

# Cache key for avatars/a.png rendered as WebP at width 2.
_STORED_WEBP_KEY = (
    "image_proxy:4215d58e0050cfe85154bf2918e1fd44b4360ce5db537ed21315d023e97cea84"
)
_ONE_DAY_SECONDS = 86400
_DEFAULT_SOURCE_LIMIT_BYTES = 52_428_800


def _make_image_bytes(
    width: int = 4, height: int = 4, image_format: str = "PNG"
) -> bytes:
    buffer = io.BytesIO()
    Image.new("RGB", (width, height)).save(buffer, format=image_format)
    return buffer.getvalue()


def _encode_cache_entry(data: bytes, mime: str) -> bytes:
    return json.dumps({"d": base64.b64encode(data).decode(), "m": mime}).encode()


def _decode_cache_entry(payload: bytes) -> tuple[bytes, str]:
    decoded = json.loads(payload)
    assert isinstance(decoded, dict)
    return base64.b64decode(decoded["d"], validate=True), str(decoded["m"])


class _MemoryCache:
    """In-memory stand-in for the Redis calls made by the image proxy."""

    def __init__(
        self,
        *,
        entries: dict[str, bytes] | None = None,
        set_error: Exception | None = None,
    ) -> None:
        self.entries: dict[str, bytes] = dict(entries) if entries else {}
        self.set_error = set_error
        self.get_calls: list[str] = []
        self.set_calls: list[tuple[str, bytes, int]] = []
        self.delete_calls: list[str] = []

    async def get(self, key: str) -> bytes | None:
        self.get_calls.append(key)
        return self.entries.get(key)

    async def set(self, key: str, value: bytes, ex: int) -> None:
        self.set_calls.append((key, value, ex))
        if self.set_error is not None:
            raise self.set_error
        self.entries[key] = value

    async def delete(self, key: str) -> None:
        self.delete_calls.append(key)
        self.entries.pop(key, None)


class _MemoryStorage(StorageBackend):
    """In-memory storage backend that records path lookups and byte limits."""

    def __init__(self, files: dict[str, bytes]) -> None:
        self.files = dict(files)
        self.exists_calls: list[str] = []
        self.read_calls: list[tuple[str, int | None]] = []

    async def save_file(
        self,
        relative_path: str,
        data: bytes,
        *,
        content_type: str | None = None,
        cache_control: str | None = None,
    ) -> str:
        raise NotImplementedError

    async def delete_file(self, file_url: str) -> None:
        raise NotImplementedError

    async def exists(self, file_url_or_path: str) -> bool:
        self.exists_calls.append(file_url_or_path)
        return file_url_or_path in self.files

    async def read_file(
        self, file_url_or_path: str, *, max_bytes: int | None = None
    ) -> bytes:
        self.read_calls.append((file_url_or_path, max_bytes))
        if file_url_or_path not in self.files:
            raise FileNotFoundError(file_url_or_path)
        return self.files[file_url_or_path]


@pytest.mark.asyncio
async def test_space_path_falls_back_to_underscored_object_and_forwards_limit() -> None:
    backend = _MemoryStorage({"/avatars/my_team_photo.png": b"12345"})

    content = await image_proxy._fetch_source_bytes(
        backend, "avatars/my team photo.png", max_bytes=5
    )

    assert content == b"12345"
    assert backend.read_calls == [
        ("/avatars/my team photo.png", 5),
        ("/avatars/my_team_photo.png", 5),
    ]


@pytest.mark.asyncio
async def test_space_path_fallback_enforces_size_limit() -> None:
    backend = _MemoryStorage({"/avatars/my_photo.png": b"123456"})

    with pytest.raises(
        ValueError, match=r"^Source image exceeds maximum size \(5 bytes\)$"
    ):
        await image_proxy._fetch_source_bytes(
            backend, "avatars/my photo.png", max_bytes=5
        )

    assert backend.read_calls == [
        ("/avatars/my photo.png", 5),
        ("/avatars/my_photo.png", 5),
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("path", "expected_calls"),
    [
        pytest.param(
            "avatars/missing.png",
            [("/avatars/missing.png", 5)],
            id="without-spaces",
        ),
        pytest.param(
            "avatars/my missing.png",
            [("/avatars/my missing.png", 5), ("/avatars/my_missing.png", 5)],
            id="with-space-and-missing-fallback",
        ),
    ],
)
async def test_missing_source_raises_file_not_found_with_expected_attempts(
    path: str, expected_calls: list[tuple[str, int | None]]
) -> None:
    backend = _MemoryStorage({})

    with pytest.raises(FileNotFoundError):
        await image_proxy._fetch_source_bytes(backend, path, max_bytes=5)

    assert backend.read_calls == expected_calls


@pytest.mark.asyncio
async def test_original_mode_recovers_via_underscored_fallback(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(image_proxy.settings, "image_max_pixels", 16)
    png_bytes = _make_image_bytes(4, 4, "PNG")
    cache = _MemoryCache()
    backend = _MemoryStorage({"/avatars/my_team_photo.png": png_bytes})

    with patch("app.deps.cache.get_cache_client", new=AsyncMock(return_value=cache)):
        result = await get_transformed_image(
            backend,
            "avatars/my team photo.png",
            width=None,
            format_preference="original",
        )

    assert result == (png_bytes, "image/png")
    assert backend.read_calls == [
        ("/avatars/my team photo.png", _DEFAULT_SOURCE_LIMIT_BYTES),
        ("/avatars/my_team_photo.png", _DEFAULT_SOURCE_LIMIT_BYTES),
    ]
    assert cache.set_calls == []
    assert cache.delete_calls == []


@pytest.mark.asyncio
async def test_original_mode_accepts_exact_pixel_budget(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(image_proxy.settings, "image_max_pixels", 16)
    png_bytes = _make_image_bytes(4, 4, "PNG")
    cache = _MemoryCache()
    backend = _MemoryStorage({"/avatars/a.png": png_bytes})

    with patch("app.deps.cache.get_cache_client", new=AsyncMock(return_value=cache)):
        result = await get_transformed_image(
            backend, "avatars/a.png", width=None, format_preference="original"
        )

    assert result == (png_bytes, "image/png")
    assert backend.read_calls == [("/avatars/a.png", _DEFAULT_SOURCE_LIMIT_BYTES)]
    assert cache.set_calls == []
    assert cache.delete_calls == []


@pytest.mark.asyncio
async def test_original_mode_refuses_image_over_pixel_budget(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(image_proxy.settings, "image_max_pixels", 15)
    png_bytes = _make_image_bytes(4, 4, "PNG")
    cache = _MemoryCache()
    backend = _MemoryStorage({"/avatars/a.png": png_bytes})

    with (
        patch("app.deps.cache.get_cache_client", new=AsyncMock(return_value=cache)),
        pytest.raises(ImagePixelLimitError) as refused,
    ):
        await get_transformed_image(
            backend, "avatars/a.png", width=None, format_preference="original"
        )

    assert refused.value.width == 4
    assert refused.value.height == 4
    assert refused.value.max_pixels == 15
    assert str(refused.value) == "image dimensions 4x4 exceed pixel budget of 15"
    assert backend.read_calls == [("/avatars/a.png", _DEFAULT_SOURCE_LIMIT_BYTES)]
    assert cache.set_calls == []
    assert cache.delete_calls == []


@pytest.mark.asyncio
async def test_original_mode_returns_unreadable_legacy_bytes_without_crashing(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(image_proxy.settings, "image_max_pixels", 15)
    cache = _MemoryCache()
    backend = _MemoryStorage({"/avatars/a.png": b"not-an-image"})

    with patch("app.deps.cache.get_cache_client", new=AsyncMock(return_value=cache)):
        result = await get_transformed_image(
            backend, "avatars/a.png", width=None, format_preference="original"
        )

    assert result == (b"not-an-image", "image/png")
    assert backend.read_calls == [("/avatars/a.png", _DEFAULT_SOURCE_LIMIT_BYTES)]
    assert cache.set_calls == []


@pytest.mark.asyncio
async def test_cached_image_at_exact_pixel_budget_is_served_without_reading_source(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(image_proxy.settings, "image_max_pixels", 16)
    cached_bytes = _make_image_bytes(4, 4, "WEBP")
    cache = _MemoryCache(
        entries={_STORED_WEBP_KEY: _encode_cache_entry(cached_bytes, "image/webp")}
    )
    backend = _MemoryStorage({"/avatars/a.png": _make_image_bytes(4, 4, "PNG")})

    with patch("app.deps.cache.get_cache_client", new=AsyncMock(return_value=cache)):
        result = await get_transformed_image(
            backend, "avatars/a.png", width=2, format_preference="webp"
        )

    assert result == (cached_bytes, "image/webp")
    assert backend.exists_calls == ["/avatars/a.png"]
    assert backend.read_calls == []
    assert cache.delete_calls == []
    assert cache.set_calls == []


@pytest.mark.asyncio
async def test_cached_image_over_pixel_budget_is_refused_without_reading_source(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(image_proxy.settings, "image_max_pixels", 15)
    cached_bytes = _make_image_bytes(4, 4, "WEBP")
    cache = _MemoryCache(
        entries={_STORED_WEBP_KEY: _encode_cache_entry(cached_bytes, "image/webp")}
    )
    backend = _MemoryStorage({"/avatars/a.png": _make_image_bytes(4, 4, "PNG")})

    with (
        patch("app.deps.cache.get_cache_client", new=AsyncMock(return_value=cache)),
        pytest.raises(ImagePixelLimitError) as refused,
    ):
        await get_transformed_image(
            backend, "avatars/a.png", width=2, format_preference="webp"
        )

    assert refused.value.width == 4
    assert refused.value.height == 4
    assert refused.value.max_pixels == 15
    assert str(refused.value) == "image dimensions 4x4 exceed pixel budget of 15"
    assert backend.exists_calls == ["/avatars/a.png"]
    assert backend.read_calls == []
    assert cache.delete_calls == []
    assert cache.set_calls == []


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("error_cls", "expected_error_name"),
    [
        pytest.param(RedisConnectionError, "ConnectionError", id="redis-connection"),
        pytest.param(RedisError, "RedisError", id="redis-error"),
        pytest.param(ConnectionError, "ConnectionError", id="builtin-connection"),
        pytest.param(TimeoutError, "TimeoutError", id="timeout"),
        pytest.param(OSError, "OSError", id="os-error"),
        pytest.param(RuntimeError, "RuntimeError", id="runtime-error"),
    ],
)
async def test_redis_write_failure_returns_transformed_image_and_logs_warning(
    error_cls: type[Exception],
    expected_error_name: str,
) -> None:
    cache = _MemoryCache(set_error=error_cls("cache unavailable"))
    backend = _MemoryStorage({"/avatars/a.png": _make_image_bytes(4, 4, "PNG")})
    runtime = image_proxy._ImageTransformRuntime(1)

    try:
        with (
            patch("app.deps.cache.get_cache_client", new=AsyncMock(return_value=cache)),
            patch.object(image_proxy, "_image_transform_runtime", runtime),
            captured_log_events(image_proxy) as events,
        ):
            transformed, mime = await get_transformed_image(
                backend, "avatars/a.png", width=2, format_preference="webp"
            )
    finally:
        runtime.executor.shutdown(wait=True)

    assert mime == "image/webp"
    with Image.open(io.BytesIO(transformed)) as output_image:
        assert output_image.format == "WEBP"
        assert output_image.size == (2, 2)

    assert backend.read_calls == [("/avatars/a.png", _DEFAULT_SOURCE_LIMIT_BYTES)]
    assert len(cache.set_calls) == 1
    written_key, written_payload, written_ttl = cache.set_calls[0]
    assert written_key == _STORED_WEBP_KEY
    assert written_ttl == _ONE_DAY_SECONDS
    assert _decode_cache_entry(written_payload) == (transformed, "image/webp")
    assert events == [
        {
            "event": "Redis cache write failed (%s)",
            "log_level": "warning",
            "positional_args": (expected_error_name,),
        }
    ]
