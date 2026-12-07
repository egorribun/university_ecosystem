"""Focused coverage for image-proxy fallback and defensive branches."""

from __future__ import annotations

import runpy
import sys
from io import BytesIO
from pathlib import Path
from typing import Literal
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from PIL import Image

from app.services.image_proxy import (
    _MAX_SOURCE_IMAGE_BYTES,
    _cache_encode,
    _fetch_source_bytes,
    _process_image,
    _sanitize_path_input,
    _validate_image_payload,
    get_transformed_image,
)
from app.services.storage import S3Storage, StaticFSStorage, StorageBackend
from app.utils.images import ImagePixelLimitError


@pytest.mark.asyncio
async def test_fetch_source_bytes_reraises_missing_file_without_space_fallback():
    backend = AsyncMock(spec=StorageBackend)
    backend.read_file.side_effect = FileNotFoundError("missing")

    with pytest.raises(FileNotFoundError):
        await _fetch_source_bytes(backend, "/static/avatar.png")

    backend.read_file.assert_awaited_once_with(
        "/static/avatar.png", max_bytes=_MAX_SOURCE_IMAGE_BYTES
    )


@pytest.mark.asyncio
async def test_image_proxy_raw_path_reads_from_relative_base_s3_backend():
    client = AsyncMock()
    stream = AsyncMock()
    stream.__aenter__.return_value = stream
    stream.read.side_effect = [b"image", b""]
    client.get_object.return_value = {"Body": stream}
    backend = S3Storage(bucket="uploads", base_url="/api/v1/img", client=client)

    assert await backend.exists("/avatars/user.png") is False
    assert await backend.exists("avatars/user.png") is True
    assert await _fetch_source_bytes(backend, "avatars/user.png") == b"image"
    client.head_object.assert_awaited_once_with(
        Bucket="uploads", Key="avatars/user.png"
    )
    client.get_object.assert_awaited_once_with(Bucket="uploads", Key="avatars/user.png")


@pytest.mark.asyncio
async def test_image_proxy_cached_source_check_uses_relative_s3_key():
    client = AsyncMock()
    backend = S3Storage(bucket="uploads", base_url="/api/v1/img", client=client)
    redis = AsyncMock()
    redis.get.return_value = _cache_encode(b"cached", "image/png")

    with (
        patch("app.deps.cache.get_cache_client", return_value=redis),
        patch("app.services.image_proxy._validate_image_payload"),
    ):
        result = await get_transformed_image(backend, "avatars/user.png")

    assert result == (b"cached", "image/png")
    client.head_object.assert_awaited_once_with(
        Bucket="uploads", Key="avatars/user.png"
    )


@pytest.mark.asyncio
async def test_image_proxy_preserves_static_public_prefix_read_path(tmp_path):
    backend = StaticFSStorage(tmp_path, base_url="/static")
    url = await backend.save_file("avatars/user.png", b"image")

    assert url == "/static/avatars/user.png"
    assert await _fetch_source_bytes(backend, url) == b"image"


@pytest.mark.anyio
async def test_get_transformed_image_cache_hit_validates_decoded_payload():
    """Cache hits must apply the image safety boundary to decoded bytes."""
    cached_data = b"cached-webp-bytes"
    redis = AsyncMock()
    redis.get.return_value = _cache_encode(cached_data, "image/webp")
    backend = AsyncMock(spec=StorageBackend)

    with (
        patch("app.deps.cache.get_cache_client", return_value=redis),
        patch("app.services.image_proxy.settings.image_max_pixels", 1234),
        patch("app.services.image_proxy._validate_image_payload") as validate_payload,
    ):
        data, mime = await get_transformed_image(
            backend, "/static/avatar.webp", width=200, format_preference="webp"
        )

    validate_payload.assert_called_once_with(cached_data, max_pixels=1234)
    assert data == cached_data
    assert mime == "image/webp"
    backend.read_file.assert_not_called()


@pytest.mark.anyio
async def test_get_transformed_image_passes_policy_snapshot_to_worker():
    """Transform workers receive the resolved pixel budget explicitly."""
    redis = AsyncMock()
    redis.get.return_value = None
    backend = AsyncMock(spec=StorageBackend)
    backend.read_file.return_value = b"source-bytes"

    with (
        patch("app.deps.cache.get_cache_client", return_value=redis),
        patch("app.services.image_proxy.settings.image_max_pixels", 1234),
        patch(
            "app.services.image_proxy._process_image",
            return_value=(b"converted", "image/webp"),
        ) as process_image,
    ):
        data, mime = await get_transformed_image(
            backend, "/static/avatar.png", width=200, format_preference="webp"
        )

    process_image.assert_called_once_with(b"source-bytes", 200, "webp", 1234)
    assert data == b"converted"
    assert mime == "image/webp"


def test_sanitize_path_input_decodes_multiple_layers():
    assert _sanitize_path_input("%2573tatic%252Fimage.jpg") == "static/image.jpg"


def test_process_image_returns_avif_when_encoding_succeeds():
    image = MagicMock()
    image.size = (1, 1)
    image.format = "PNG"
    image.__enter__.return_value = image

    def save(buffer, *, format, quality, speed, max_threads):
        assert format == "AVIF"
        assert quality == 60
        assert speed == 8
        assert max_threads == 1
        buffer.write(b"avif-data")

    image.save.side_effect = save

    with patch("app.services.image_proxy.Image.open", return_value=image):
        data, mime = _process_image(b"source", None, "avif")

    assert data == b"avif-data"
    assert mime == "image/avif"
    assert image.save.call_args.kwargs == {
        "format": "AVIF",
        "quality": 60,
        "speed": 8,
        "max_threads": 1,
    }


@pytest.mark.parametrize("mode", ["RGB", "RGBA"])
@pytest.mark.parametrize("handler", ["external_plugin", "native_handler"])
def test_process_image_avif_real_codec_round_trip(
    monkeypatch: pytest.MonkeyPatch, mode: str, handler: str
) -> None:
    """Exercise each real AVIF handler, without claiming startup selection."""
    Image.init()
    native_avif = sys.modules["PIL.AvifImagePlugin"]
    external_avif = sys.modules["pillow_avif.AvifImagePlugin"]
    codec = external_avif if handler == "external_plugin" else native_avif
    assert codec.SUPPORTED

    original_save = Image.SAVE["AVIF"]
    original_open = Image.OPEN["AVIF"]
    with monkeypatch.context() as registry:
        registry.setitem(Image.SAVE, "AVIF", codec._save)
        registry.setitem(Image.OPEN, "AVIF", (codec.AvifImageFile, codec._accept))

        color = (80, 120, 160)
        fill = color if mode == "RGB" else (*color, 0)
        with Image.new(mode, (32, 16), fill) as source:
            if mode == "RGBA":
                source.paste((*color, 255), (16, 0, 32, 16))
            with BytesIO() as payload:
                source.save(payload, format="PNG")
                source_data = payload.getvalue()

        data, mime = _process_image(source_data, 8, "avif", max_pixels=1024)

        # An encoding failure silently falling back to WebP must fail this test.
        assert mime == "image/avif"
        with Image.open(BytesIO(data)) as decoded:
            assert isinstance(decoded, codec.AvifImageFile)
            assert decoded.format == "AVIF"
            assert decoded.size == (8, 4)
            decoded.load()
            with decoded.convert("RGBA") as rgba:
                opaque = rgba.getpixel((7, 2))
                # AVIF is lossy; inspect opaque pixels away from the alpha edge.
                assert all(
                    abs(actual - expected) <= 20
                    for actual, expected in zip(opaque[:3], color, strict=True)
                )
                assert opaque[3] >= 250
                if mode == "RGBA":
                    assert rgba.getpixel((0, 2))[3] <= 5

    assert Image.SAVE["AVIF"] is original_save
    assert Image.OPEN["AVIF"] is original_open


def test_process_image_does_not_resize_when_width_matches_source():
    """A matching width must preserve the source image without a no-op resize."""
    image = MagicMock()
    image.size = (100, 50)
    image.format = "PNG"
    image.__enter__.return_value = image

    def save(buffer, *, format, **_kwargs):
        assert format == "PNG"
        buffer.write(b"png-data")

    image.save.side_effect = save

    with patch("app.services.image_proxy.Image.open", return_value=image):
        data, mime = _process_image(b"source", 100, "original")

    image.resize.assert_not_called()
    assert data == b"png-data"
    assert mime == "image/png"


def test_process_image_resize_preserves_aspect_ratio():
    """A downscale must compute a concrete proportional target height."""
    source = Image.new("RGB", (10, 20), color="red")
    source_buffer = BytesIO()
    source.save(source_buffer, format="PNG")

    data, mime = _process_image(source_buffer.getvalue(), 5, "original")

    with Image.open(BytesIO(data)) as resized:
        assert resized.size == (5, 10)
    assert mime == "image/png"


def test_process_image_original_without_format_uses_canonical_jpeg_encoder_name():
    """A format-less Pillow image must use the canonical encoder spelling."""
    image = MagicMock()
    image.size = (10, 10)
    image.format = None
    image.__enter__.return_value = image

    def save(buffer, *, format, **_kwargs):
        assert format == "JPEG"
        buffer.write(b"jpeg-data")

    image.save.side_effect = save

    with patch("app.services.image_proxy.Image.open", return_value=image):
        data, mime = _process_image(b"source", None, "original")

    assert data == b"jpeg-data"
    assert mime == "image/jpeg"


def test_validate_image_payload_preserves_pixel_budget_on_decoder_bomb():
    """Decoder failures retain the caller's policy budget in the domain error."""
    from PIL import Image as PILImage

    with patch(
        "app.services.image_proxy.Image.open",
        side_effect=PILImage.DecompressionBombError("decoder bomb"),
    ):
        with pytest.raises(ImagePixelLimitError) as exc_info:
            _validate_image_payload(b"bomb", max_pixels=123)

    assert exc_info.value.max_pixels == 123


def test_process_image_resize_uses_resolved_high_quality_filter():
    """Resizing must pass the configured Pillow filter through unchanged."""
    image = MagicMock()
    image.size = (100, 50)
    image.format = "PNG"
    image.__enter__.return_value = image
    resized = MagicMock()
    resized.format = "PNG"
    image.resize.return_value = resized
    resized.save.side_effect = lambda buffer, *, format, **_kwargs: (
        buffer.write(b"resized-png") if format == "PNG" else None
    )
    expected_filter = object()

    with (
        patch("app.services.image_proxy.Image.open", return_value=image),
        patch(
            "app.services.image_proxy._resolve_resample_filter",
            return_value=expected_filter,
        ),
    ):
        data, mime = _process_image(b"source", 50, "original")

    image.resize.assert_called_once_with((50, 25), resample=expected_filter)
    assert data == b"resized-png"
    assert mime == "image/png"


def test_process_image_webp_uses_quality_and_method_contract():
    """WebP output must keep the explicit quality and encoder method."""
    image = MagicMock()
    image.size = (100, 50)
    image.format = "PNG"
    image.__enter__.return_value = image

    def save(buffer, *, format, quality, method):
        assert format == "WEBP"
        assert quality == 80
        assert method == 6
        buffer.write(b"webp-data")

    image.save.side_effect = save

    with patch("app.services.image_proxy.Image.open", return_value=image):
        data, mime = _process_image(b"source", None, "webp")

    assert image.save.call_args.kwargs == {
        "format": "WEBP",
        "quality": 80,
        "method": 6,
    }
    assert data == b"webp-data"
    assert mime == "image/webp"


def test_image_proxy_imports_without_the_avif_plugin():
    module_path = Path(__file__).parents[1] / "app" / "services" / "image_proxy.py"

    with patch.dict(sys.modules, {"pillow_avif": None}):
        namespace = runpy.run_path(
            str(module_path), run_name="image_proxy_branch_probe"
        )

    assert namespace["_cache_decode"](
        namespace["_cache_encode"](b"data", "image/png")
    ) == (b"data", "image/png")


@pytest.mark.parametrize("mode", ["RGBA", "LA", "P"])
def test_process_image_original_downscale_preserves_png_and_alpha(mode: str) -> None:
    """Original-mode PNG resizing must not attempt the JPEG-only fallback."""
    with Image.new(mode, (32, 16)) as source, BytesIO() as payload:
        source.save(payload, format="PNG")
        data, mime = _process_image(payload.getvalue(), 8, "original")

    assert mime == "image/png"
    with Image.open(BytesIO(data)) as resized:
        assert resized.format == "PNG"
        assert resized.size == (8, 4)
        assert resized.mode == mode
        if mode == "RGBA":
            assert resized.getpixel((0, 0))[3] == 0
        elif mode == "LA":
            assert resized.getpixel((0, 0))[1] == 0


@pytest.mark.parametrize("format_preference", ["original", "webp"])
def test_process_image_downscale_keeps_at_least_one_row(
    format_preference: Literal["original", "webp"],
) -> None:
    """A valid panoramic source must not become a zero-height target."""
    with Image.new("RGB", (2000, 1), "red") as source, BytesIO() as payload:
        source.save(payload, format="PNG")
        data, mime = _process_image(payload.getvalue(), 8, format_preference)

    assert mime == ("image/png" if format_preference == "original" else "image/webp")
    with Image.open(BytesIO(data)) as resized:
        assert resized.size == (8, 1)
