"""Cache invalidation contracts for the remaining image-proxy mutants."""

import hashlib
import io
from unittest.mock import AsyncMock, patch

import pytest
from PIL import Image

from app.services import image_proxy
from app.services.image_proxy import _cache_encode, get_transformed_image
from app.services.storage import StorageBackend
from tests.helpers.log_events import captured_log_events


@pytest.mark.asyncio
async def test_cached_source_path_preserves_leading_non_separator_characters():
    redis = AsyncMock()
    redis.get.return_value = _cache_encode(b"cached", "image/webp")
    backend = AsyncMock(spec=StorageBackend)
    backend.exists.return_value = True

    with patch("app.deps.cache.get_cache_client", return_value=redis):
        assert await get_transformed_image(
            backend, "/XXavatars/current.png", width=200, format_preference="webp"
        ) == (b"cached", "image/webp")

    backend.exists.assert_awaited_once_with("/XXavatars/current.png")
    backend.read_file.assert_not_awaited()


@pytest.mark.asyncio
async def test_deleted_cached_source_evicts_the_exact_requested_cache_key():
    path = "avatars/deleted.png"
    expected_key = (
        "image_proxy:" + hashlib.sha256(f"{path}:200:webp".encode()).hexdigest()
    )
    redis = AsyncMock()
    redis.get.return_value = _cache_encode(b"stale", "image/webp")
    backend = AsyncMock(spec=StorageBackend)
    backend.exists.return_value = False

    with patch("app.deps.cache.get_cache_client", return_value=redis):
        with pytest.raises(ValueError, match="Could not load image"):
            await get_transformed_image(
                backend, path, width=200, format_preference="webp"
            )

    redis.delete.assert_awaited_once_with(expected_key)
    backend.read_file.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "error_type", [ConnectionError, TimeoutError, OSError, RuntimeError]
)
async def test_stale_cache_eviction_warning_retains_context_and_original_error(
    error_type,
):
    error = error_type("Redis unavailable")
    redis = AsyncMock()
    redis.get.return_value = _cache_encode(b"stale", "image/webp")
    redis.delete.side_effect = error
    backend = AsyncMock(spec=StorageBackend)
    backend.exists.return_value = False

    with (
        patch("app.deps.cache.get_cache_client", return_value=redis),
        patch("app.services.image_proxy.logger.warning") as warning,
    ):
        with pytest.raises(ValueError, match="Could not load image"):
            await get_transformed_image(
                backend, "avatars/deleted.png", width=200, format_preference="webp"
            )

    warning.assert_called_once_with("Redis stale image eviction failed: %s", error)
    backend.read_file.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize("eviction_error", [None, ConnectionError("Redis unavailable")])
async def test_corrupt_cached_image_is_reported_evicted_and_read_from_storage(
    eviction_error,
):
    source = io.BytesIO()
    Image.new("RGB", (2, 2)).save(source, format="PNG")
    redis = AsyncMock()
    redis.get.return_value = b"not a cached image"
    redis.delete.side_effect = eviction_error
    backend = AsyncMock(spec=StorageBackend)
    backend.exists.return_value = True
    backend.read_file.return_value = source.getvalue()

    with (
        patch("app.deps.cache.get_cache_client", return_value=redis),
        captured_log_events(image_proxy) as events,
    ):
        result = await get_transformed_image(backend, "avatars/current.png")

    assert result == (source.getvalue(), "image/png")
    redis.delete.assert_awaited_once()
    expected = [
        {
            "event": "Redis cached image payload corrupt (%s)",
            "log_level": "warning",
            "positional_args": ("JSONDecodeError",),
        }
    ]
    if eviction_error is not None:
        expected.append(
            {
                "event": "Redis corrupt image eviction failed: %s",
                "log_level": "warning",
                "positional_args": (eviction_error,),
            }
        )
    assert events == expected


@pytest.mark.asyncio
async def test_one_event_loop_keeps_one_admission_limit_while_it_is_held() -> None:
    runtime = image_proxy._ImageTransformRuntime(1)
    try:
        slots = runtime.slots_for_running_loop()

        assert runtime.slots_for_running_loop() is slots
        assert runtime.original_slots_for_running_loop() is not slots
    finally:
        runtime.executor.shutdown(wait=False)
