from io import BytesIO
from types import SimpleNamespace
from unittest.mock import MagicMock, call, patch, sentinel

import pytest
from PIL import Image

import app.utils.images as img_mod
from app.utils.images import sanitize_svg
from tests.helpers.log_events import captured_log_events


def test_sanitize_svg_valid():
    svg_data = (
        b'<svg xmlns="http://www.w3.org/2000/svg">'
        b'<circle cx="50" cy="50" r="40"/></svg>'
    )
    result = img_mod.sanitize_svg(svg_data)
    assert result == svg_data


def test_sanitize_svg_invalid():
    # Attempting XXE or just malformed XML
    malicious_svg = (
        b'<!DOCTYPE svg [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><svg>&xxe;</svg>'
    )
    with pytest.raises(ValueError, match="Invalid or malicious SVG data"):
        img_mod.sanitize_svg(malicious_svg)


def test_optimize_image_to_webp():
    # Create a small red pixel PNG
    png_data = (
        b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01"
        b"\x08\x02\x00\x00\x00\x90wS\xde\x00\x00\x00\x0cIDATx\x9cc\xf8\xff\xff?"
        b"\x00\x05\xfe\x02\xfe\x0dcG\x04\x00\x00\x00\x00IEND\xaeB`\x82"
    )

    optimized, mime = img_mod.optimize_image(png_data)
    assert mime == "image/webp"
    assert optimized.startswith(b"RIFF")
    assert b"WEBP" in optimized[:12]


def test_optimize_image_svg_passthrough():
    svg_data = b"<svg><circle/></svg>"
    optimized, mime = img_mod.optimize_image(svg_data, content_type="image/svg+xml")
    assert mime == "image/svg+xml"
    assert optimized == svg_data


def test_images_vips_import_error():
    """Test importing app.utils.images when images_vips is not available."""
    import importlib.util

    spec = importlib.util.find_spec("app.utils.images")
    assert spec is not None and spec.loader is not None
    isolated = importlib.util.module_from_spec(spec)
    with patch.dict("sys.modules", {"app.utils.images_vips": None}):
        spec.loader.exec_module(isolated)

    assert isolated.VIPS_AVAILABLE is False
    assert isolated.optimize_image_vips is None


def test_resolve_resample_filter_fallbacks():
    """Test fallback logic in _resolve_resample_filter when Image.Resampling is missing."""
    from PIL import Image

    from app.utils.images import _resolve_resample_filter

    with (
        patch.object(Image, "Resampling", None, create=True),
        patch.object(Image, "LANCZOS", 999, create=True),
    ):
        assert _resolve_resample_filter() == 999

    with (
        patch.object(Image, "Resampling", None, create=True),
        patch.object(Image, "LANCZOS", None, create=True),
    ):
        with pytest.raises(
            AttributeError, match="Pillow installation does not expose a LANCZOS filter"
        ):
            _resolve_resample_filter()


def test_resolve_resample_filter_uses_exact_resampling_attribute_name():
    """Do not treat an unrelated uppercase attribute as Pillow's enum."""
    from app.utils.images import _resolve_resample_filter

    fake_resampling = SimpleNamespace(LANCZOS=111)
    fake_image = SimpleNamespace(
        Resampling=None,
        RESAMPLING=fake_resampling,
        LANCZOS=222,
    )

    with patch.object(img_mod, "Image", fake_image):
        assert _resolve_resample_filter() == 222


def test_resolve_resample_filter_prefers_enum_over_legacy_alias():
    """Prefer Pillow's enum value when both resampling APIs are present."""
    from app.utils.images import _resolve_resample_filter

    fake_image = SimpleNamespace(
        Resampling=SimpleNamespace(LANCZOS=111),
        LANCZOS=222,
    )

    with patch.object(img_mod, "Image", fake_image):
        assert _resolve_resample_filter() == 111


def test_resolve_resample_filter_handles_absent_resampling_attribute():
    """A Pillow build without ``Resampling`` still uses the legacy filter."""
    from app.utils.images import _resolve_resample_filter

    with patch.object(img_mod, "Image", SimpleNamespace(LANCZOS=222)):
        assert _resolve_resample_filter() == 222


def test_resolve_resample_filter_reports_missing_legacy_attribute():
    """A Pillow build without either resampling API fails with our contract error."""
    from app.utils.images import _resolve_resample_filter

    with patch.object(img_mod, "Image", SimpleNamespace(Resampling=None)):
        with pytest.raises(
            AttributeError, match="Pillow installation does not expose a LANCZOS filter"
        ):
            _resolve_resample_filter()


def test_optimize_image_pillow_resize_and_bounds():
    """Test thumbnail resizing in Pillow and zero/negative bounds handling."""
    from io import BytesIO

    from PIL import Image as PILImage

    # Force VIPS_AVAILABLE=False for this test
    old_vips = img_mod.VIPS_AVAILABLE
    img_mod.VIPS_AVAILABLE = False
    try:
        # 10x10 red square
        img = PILImage.new("RGB", (10, 10), color="red")
        buf = BytesIO()
        img.save(buf, format="PNG")
        png_data = buf.getvalue()

        # Small bounds -> forces resizing branch
        _, mime = img_mod.optimize_image(png_data, max_width=5, max_height=5)
        assert mime == "image/webp"

        # Zero bounds -> sets to 1920 default
        _, mime_defaults = img_mod.optimize_image(png_data, max_width=0, max_height=0)
        assert mime_defaults == "image/webp"
    finally:
        img_mod.VIPS_AVAILABLE = old_vips


@pytest.mark.parametrize("mode", ["RGBA", "LA"])
def test_pillow_thumbnail_real_codec_preserves_transparency(
    monkeypatch: pytest.MonkeyPatch, mode: str
) -> None:
    """Keep alpha and colors through a substantial Pillow-only downscale."""
    from io import BytesIO

    from PIL import Image

    if mode == "RGBA":
        transparent = (80, 120, 160, 0)
        opaque = (80, 120, 160, 255)
        expected_rgb = (80, 120, 160)
    else:
        transparent = (120, 0)
        opaque = (120, 255)
        expected_rgb = (120, 120, 120)

    with Image.new(mode, (64, 32), transparent) as source:
        source.paste(opaque, (32, 0, 64, 32))
        with BytesIO() as payload:
            source.save(payload, format="PNG")
            source_data = payload.getvalue()

    original_vips_available = img_mod.VIPS_AVAILABLE
    with monkeypatch.context() as backend:
        backend.setattr(img_mod, "VIPS_AVAILABLE", False)
        data, mime = img_mod.optimize_image(
            source_data,
            max_width=8,
            max_height=4,
            max_pixels=2048,
            content_type="image/png",
        )

    assert img_mod.VIPS_AVAILABLE is original_vips_available
    assert mime == "image/webp"
    with Image.open(BytesIO(data)) as decoded:
        assert decoded.format == "WEBP"
        assert decoded.size == (8, 4)
        decoded.load()
        with decoded.convert("RGBA") as rgba:
            assert rgba.getpixel((0, 2))[3] <= 5
            right = rgba.getpixel((7, 2))
            assert right[3] >= 250
            # WebP is lossy; inspect opaque pixels away from the alpha edge.
            assert all(
                abs(actual - expected) <= 20
                for actual, expected in zip(right[:3], expected_rgb, strict=True)
            )


def test_optimize_image_pillow_uses_selected_resample_filter():
    """Pass the quality filter into Pillow's thumbnail operation."""
    from io import BytesIO

    from PIL import Image as PILImage

    image = PILImage.new("RGB", (10, 10), color="green")
    buffer = BytesIO()
    image.save(buffer, format="PNG")

    old_vips = img_mod.VIPS_AVAILABLE
    img_mod.VIPS_AVAILABLE = False
    try:
        with (
            patch.object(
                img_mod,
                "_resolve_resample_filter",
                return_value=sentinel.resample,
            ),
            patch.object(PILImage.Image, "thumbnail") as thumbnail,
        ):
            optimized, mime = img_mod.optimize_image(
                buffer.getvalue(), max_width=5, max_height=5
            )
    finally:
        img_mod.VIPS_AVAILABLE = old_vips

    assert mime == "image/webp"
    assert optimized
    thumbnail.assert_called_once_with((5, 5), resample=sentinel.resample)


def test_optimize_image_pillow_uses_bounded_webp_save_options():
    """Keep Pillow's output policy explicit when encoding the fallback payload."""
    from io import BytesIO

    from PIL import Image as PILImage

    image = PILImage.new("RGB", (2, 2), color="green")
    source = BytesIO()
    image.save(source, format="PNG")

    old_vips = img_mod.VIPS_AVAILABLE
    img_mod.VIPS_AVAILABLE = False
    try:
        with patch.object(
            PILImage.Image, "save", autospec=True, wraps=PILImage.Image.save
        ) as save:
            optimized, mime = img_mod.optimize_image(source.getvalue())
    finally:
        img_mod.VIPS_AVAILABLE = old_vips

    assert optimized.startswith(b"RIFF")
    assert mime == "image/webp"
    assert save.call_count == 1
    assert save.call_args.kwargs == {
        "format": "WEBP",
        "method": 6,
        "quality": 85,
        "lossless": False,
    }


def test_optimize_image_pillow_rechecks_transposed_dimensions_with_budget():
    """The post-EXIF validation must retain the caller's pixel budget."""
    from io import BytesIO

    from PIL import Image as PILImage

    image = PILImage.new("RGB", (2, 2), color="green")
    source = BytesIO()
    image.save(source, format="PNG")

    old_vips = img_mod.VIPS_AVAILABLE
    img_mod.VIPS_AVAILABLE = False
    try:
        with patch.object(img_mod, "validate_image_dimensions") as validate:
            optimized, mime = img_mod.optimize_image(source.getvalue(), max_pixels=3)
    finally:
        img_mod.VIPS_AVAILABLE = old_vips

    assert optimized
    assert mime == "image/webp"
    assert validate.call_args_list == [
        call(2, 2, max_pixels=3),
        call(2, 2, max_pixels=3),
    ]


def test_optimize_image_pillow_uses_canonical_webp_format_name():
    """Keep Pillow's format selector canonical for deterministic encoding."""
    from io import BytesIO

    from PIL import Image as PILImage

    image = PILImage.new("RGB", (2, 2), color="green")
    source = BytesIO()
    image.save(source, format="PNG")

    old_vips = img_mod.VIPS_AVAILABLE
    img_mod.VIPS_AVAILABLE = False
    try:
        with patch.object(
            PILImage.Image, "save", autospec=True, wraps=PILImage.Image.save
        ) as save:
            optimized, mime = img_mod.optimize_image(source.getvalue())
    finally:
        img_mod.VIPS_AVAILABLE = old_vips

    assert optimized.startswith(b"RIFF")
    assert mime == "image/webp"
    assert save.call_args.kwargs["format"] == "WEBP"


def test_optimize_image_pillow_resizes_when_only_width_exceeds_bound():
    """Both dimensions are bounds: exceeding either one must trigger resize."""
    from io import BytesIO

    from PIL import Image as PILImage

    image = PILImage.new("RGB", (10, 4), color="purple")
    source = BytesIO()
    image.save(source, format="PNG")

    old_vips = img_mod.VIPS_AVAILABLE
    img_mod.VIPS_AVAILABLE = False
    try:
        optimized, mime = img_mod.optimize_image(
            source.getvalue(), max_width=5, max_height=5
        )
    finally:
        img_mod.VIPS_AVAILABLE = old_vips

    assert mime == "image/webp"
    with PILImage.open(BytesIO(optimized)) as resized:
        assert resized.size == (5, 2)


def test_optimize_image_pillow_keeps_inclusive_height_bound():
    """An image exactly at the height bound must not enter the resize path."""
    from io import BytesIO

    from PIL import Image as PILImage

    image = PILImage.new("RGB", (4, 5), color="purple")
    source = BytesIO()
    image.save(source, format="PNG")

    old_vips = img_mod.VIPS_AVAILABLE
    img_mod.VIPS_AVAILABLE = False
    try:
        with patch.object(
            img_mod,
            "_resolve_resample_filter",
            side_effect=AssertionError("inclusive height bound must not resize"),
        ):
            optimized, mime = img_mod.optimize_image(
                source.getvalue(), max_width=5, max_height=5
            )
    finally:
        img_mod.VIPS_AVAILABLE = old_vips

    assert mime == "image/webp"
    with PILImage.open(BytesIO(optimized)) as bounded:
        assert bounded.size == (4, 5)


def test_optimize_image_pillow_keeps_inclusive_width_bound():
    """An image exactly at the width bound must not enter the resize path."""
    from io import BytesIO

    from PIL import Image as PILImage

    image = PILImage.new("RGB", (5, 4), color="purple")
    source = BytesIO()
    image.save(source, format="PNG")

    old_vips = img_mod.VIPS_AVAILABLE
    img_mod.VIPS_AVAILABLE = False
    try:
        with patch.object(
            img_mod,
            "_resolve_resample_filter",
            side_effect=AssertionError("inclusive width bound must not resize"),
        ):
            optimized, mime = img_mod.optimize_image(
                source.getvalue(), max_width=5, max_height=5
            )
    finally:
        img_mod.VIPS_AVAILABLE = old_vips

    assert mime == "image/webp"
    with PILImage.open(BytesIO(optimized)) as bounded:
        assert bounded.size == (5, 4)


def test_optimize_image_vips_failure_fallback():
    """Test fallback to Pillow if VIPS optimization raises an exception."""
    from io import BytesIO

    from PIL import Image as PILImage

    img = PILImage.new("RGB", (2, 2), color="blue")
    buf = BytesIO()
    img.save(buf, format="PNG")
    png_data = buf.getvalue()

    mock_vips_opt = MagicMock(side_effect=Exception("Simulated VIPS failure"))
    with (
        patch("app.utils.images.VIPS_AVAILABLE", True),
        patch("app.utils.images.optimize_image_vips", mock_vips_opt),
    ):
        _, mime = img_mod.optimize_image(png_data, max_width=5, max_height=5)
        assert mime == "image/webp"
        mock_vips_opt.assert_called_once()


def test_optimize_image_passes_default_pixel_budget_to_vips():
    """The fast path must enforce the default budget when callers omit it."""
    from io import BytesIO

    from PIL import Image as PILImage

    image = PILImage.new("RGB", (2, 2), color="blue")
    buffer = BytesIO()
    image.save(buffer, format="PNG")
    mock_vips_opt = MagicMock(return_value=(b"optimized", "image/webp"))

    with (
        patch("app.utils.images.VIPS_AVAILABLE", True),
        patch("app.utils.images.optimize_image_vips", mock_vips_opt),
    ):
        img_mod.optimize_image(buffer.getvalue())

    assert (
        mock_vips_opt.call_args.kwargs["max_pixels"] == img_mod.DEFAULT_MAX_IMAGE_PIXELS
    )


@pytest.mark.parametrize(
    "pixel_budget", [0, -1, img_mod.MAX_CONFIGURED_IMAGE_PIXELS + 1]
)
def test_optimize_image_rejects_out_of_range_pixel_budget(pixel_budget):
    with pytest.raises(ValueError, match="Image pixel budget must be between"):
        img_mod.optimize_image(b"not-an-image-payload", max_pixels=pixel_budget)


def test_optimize_image_accepts_configured_pixel_budget_upper_bound():
    """The configured pixel budget is an inclusive safety boundary."""
    mock_vips_opt = MagicMock(return_value=(b"optimized", "image/webp"))
    with (
        patch("app.utils.images.VIPS_AVAILABLE", True),
        patch("app.utils.images.optimize_image_vips", mock_vips_opt),
    ):
        optimized, mime = img_mod.optimize_image(
            b"not-an-image-payload",
            max_pixels=img_mod.MAX_CONFIGURED_IMAGE_PIXELS,
        )

    assert optimized == b"optimized"
    assert mime == "image/webp"
    assert (
        mock_vips_opt.call_args.kwargs["max_pixels"]
        == img_mod.MAX_CONFIGURED_IMAGE_PIXELS
    )


def test_optimize_image_does_not_swallow_vips_pixel_limit_error():
    pixel_error = img_mod.ImagePixelLimitError(10, 10, 3)
    with (
        patch("app.utils.images.VIPS_AVAILABLE", True),
        patch(
            "app.utils.images.optimize_image_vips", MagicMock(side_effect=pixel_error)
        ),
    ):
        with pytest.raises(img_mod.ImagePixelLimitError, match="pixel budget"):
            img_mod.optimize_image(b"not-an-image-payload")


def test_image_pixel_limit_error_messages_distinguish_decoder_and_dimensions():
    dimension_error = img_mod.ImagePixelLimitError(10, 20, 100)
    decoder_error = img_mod.ImagePixelLimitError(None, None, 100)

    assert (
        dimension_error.width,
        dimension_error.height,
        dimension_error.max_pixels,
    ) == (
        10,
        20,
        100,
    )
    assert (decoder_error.width, decoder_error.height, decoder_error.max_pixels) == (
        None,
        None,
        100,
    )
    assert str(dimension_error) == ("image dimensions 10x20 exceed pixel budget of 100")
    assert str(decoder_error) == "image exceeds pixel budget of 100"


def test_decompression_bomb_factory_preserves_policy_budget():
    error = img_mod.ImagePixelLimitError.from_decompression_bomb(123)

    assert error.width is None
    assert error.height is None
    assert error.max_pixels == 123


def test_optimize_image_normalizes_pillow_decompression_bomb_error():
    """Pillow's decoder-level bomb exception must use the 413 domain contract."""
    from PIL import Image as PILImage

    old_vips = img_mod.VIPS_AVAILABLE
    img_mod.VIPS_AVAILABLE = False
    try:
        with patch.object(
            img_mod.Image,
            "open",
            side_effect=PILImage.DecompressionBombError("decoder bomb"),
        ):
            with pytest.raises(
                img_mod.ImagePixelLimitError, match="pixel budget"
            ) as exc_info:
                img_mod.optimize_image(b"decoder-bomb", max_pixels=3)
            assert exc_info.value.max_pixels == 3
    finally:
        img_mod.VIPS_AVAILABLE = old_vips


def test_optimize_image_invalid_data():
    """Test optimize_image raises ValueError on invalid image bytes."""
    with patch("app.utils.images.VIPS_AVAILABLE", False):
        with pytest.raises(ValueError, match="Invalid image data"):
            img_mod.optimize_image(b"not-an-image-payload")


def test_optimize_image_negative_bounds():
    from io import BytesIO

    from PIL import Image as PILImage

    img = PILImage.new("RGB", (2, 2), color="red")
    buf = BytesIO()
    img.save(buf, format="PNG")
    png_data = buf.getvalue()
    _, mime = img_mod.optimize_image(png_data, max_width=-10, max_height=-5)
    assert mime == "image/webp"


def test_optimize_image_with_exif_orientation():
    from io import BytesIO

    from PIL import Image as PILImage

    old_vips = img_mod.VIPS_AVAILABLE
    img_mod.VIPS_AVAILABLE = False
    try:
        img = PILImage.new("RGB", (10, 10), color="blue")
        exif = img.getexif()
        exif[274] = 3
        buf = BytesIO()
        img.save(buf, format="JPEG", exif=exif)
        jpg_data = buf.getvalue()
        _optimized, mime = img_mod.optimize_image(jpg_data)
        assert mime == "image/webp"
    finally:
        img_mod.VIPS_AVAILABLE = old_vips


def test_optimize_image_exif_transpose_none_coverage():
    from io import BytesIO
    from unittest.mock import patch

    from PIL import Image as PILImage

    old_vips = img_mod.VIPS_AVAILABLE
    img_mod.VIPS_AVAILABLE = False
    try:
        img = PILImage.new("RGB", (10, 10), color="blue")
        buf = BytesIO()
        img.save(buf, format="JPEG")
        jpg_data = buf.getvalue()

        with patch("app.utils.images.ImageOps.exif_transpose", return_value=None):
            _optimized, mime = img_mod.optimize_image(jpg_data)
            assert mime == "image/webp"
    finally:
        img_mod.VIPS_AVAILABLE = old_vips


def test_optimize_image_enforces_pixel_budget_before_decode():
    """Reject images above the configured pixel budget before EXIF processing."""
    from io import BytesIO
    from unittest.mock import patch

    from PIL import Image as PILImage

    img = PILImage.new("RGB", (2, 2), color="green")
    buf = BytesIO()
    img.save(buf, format="PNG")
    png_data = buf.getvalue()

    old_vips = img_mod.VIPS_AVAILABLE
    img_mod.VIPS_AVAILABLE = False
    try:
        with patch("app.utils.images.ImageOps.exif_transpose") as transpose:
            with pytest.raises(img_mod.ImagePixelLimitError, match="pixel budget"):
                img_mod.optimize_image(png_data, max_pixels=3)
        transpose.assert_not_called()
    finally:
        img_mod.VIPS_AVAILABLE = old_vips


def test_optimize_image_accepts_exact_pixel_budget():
    from io import BytesIO

    from PIL import Image as PILImage

    img = PILImage.new("RGB", (2, 2), color="green")
    buf = BytesIO()
    img.save(buf, format="PNG")

    old_vips = img_mod.VIPS_AVAILABLE
    img_mod.VIPS_AVAILABLE = False
    try:
        _optimized, mime = img_mod.optimize_image(buf.getvalue(), max_pixels=4)
    finally:
        img_mod.VIPS_AVAILABLE = old_vips

    assert mime == "image/webp"


def test_optimize_image_accepts_the_minimum_inclusive_pixel_budget():
    """The smallest configured budget remains inclusive for a 1x1 image."""
    from io import BytesIO

    from PIL import Image as PILImage

    image = PILImage.new("RGB", (1, 1), color="green")
    source = BytesIO()
    image.save(source, format="PNG")

    old_vips = img_mod.VIPS_AVAILABLE
    img_mod.VIPS_AVAILABLE = False
    try:
        _optimized, mime = img_mod.optimize_image(source.getvalue(), max_pixels=1)
    finally:
        img_mod.VIPS_AVAILABLE = old_vips

    assert mime == "image/webp"


def test_validate_image_dimensions_accepts_one_pixel_budget():
    """A 1x1 raster exactly consumes, but does not exceed, budget one."""
    assert (img_mod.validate_image_dimensions(1, 1, max_pixels=1)) is None


@pytest.mark.parametrize(
    ("width", "height", "budget", "message"),
    [
        (0, 1, 4, "Image dimensions must be positive"),
        (1, 0, 4, "Image dimensions must be positive"),
        (1, 1, 0, "Image pixel budget must be positive"),
        ("bad", 1, 4, "Image dimensions must be finite integers"),
    ],
)
def test_validate_image_dimensions_rejects_invalid_values(
    width, height, budget, message
):
    with pytest.raises(ValueError, match=f"^{message}$"):
        img_mod.validate_image_dimensions(width, height, max_pixels=budget)


def test_validate_image_dimensions_reports_non_numeric_values_consistently():
    """Keep the stable domain error for values that cannot be coerced."""
    with pytest.raises(ValueError) as exc_info:
        img_mod.validate_image_dimensions("bad", 1, max_pixels=4)

    assert str(exc_info.value) == "Image dimensions must be finite integers"


def test_validate_image_dimensions_rejects_large_integer_overflow_boundary():
    """Keep the pixel-budget comparison exact beyond IEEE-754 precision."""
    # At this magnitude, converting ``budget / height`` to float rounds the
    # exact half-unit quotient up to the next representable integer.  The
    # implementation must retain integer floor-division semantics so an area
    # that exceeds the inclusive budget cannot be accepted.
    budget = 9_007_199_254_740_995
    width = 4_503_599_627_370_498

    with pytest.raises(img_mod.ImagePixelLimitError) as exc_info:
        img_mod.validate_image_dimensions(width, 2, max_pixels=budget)

    assert exc_info.value.max_pixels == budget
    # The error must name the rejected raster, not just the budget: callers
    # log these to diagnose which upload tripped the limit, and the
    # width-only ``None`` form is reserved for Pillow's decoder-level bomb
    # where the true dimensions are unknown.
    assert exc_info.value.width == width
    assert exc_info.value.height == 2
    assert str(exc_info.value) == (
        f"image dimensions {width}x2 exceed pixel budget of {budget}"
    )


def test_validate_image_dimensions_stays_exact_beyond_float_precision():
    """Integer division keeps the budget exact where float division rounds up."""
    width, height = 2**53 + 2, 3
    budget = 3 * (2**53 + 1) + 2  # width * height exceeds it by one pixel

    with pytest.raises(img_mod.ImagePixelLimitError) as exc_info:
        img_mod.validate_image_dimensions(width, height, max_pixels=budget)

    assert (exc_info.value.width, exc_info.value.height) == (width, height)
    assert exc_info.value.max_pixels == budget


def test_sanitize_svg_reports_exact_value_error_message_for_invalid_xml() -> None:
    with pytest.raises(ValueError) as exc_info:
        sanitize_svg(b"<svg><unclosed>")

    assert str(exc_info.value) == "Invalid or malicious SVG data"


# Exact contracts of dimension checks, fallbacks and metadata re-encoding.


def _raster(
    image_format: str, *, frames: int = 1, size: tuple[int, int] = (3, 2), **options
) -> bytes:
    colours = ["red", "green", "blue", "white"]
    pictures = [Image.new("RGB", size, colours[index % 4]) for index in range(frames)]
    buffer = BytesIO()
    if frames > 1:
        options |= {"save_all": True, "append_images": pictures[1:]}
    pictures[0].save(buffer, format=image_format, **options)
    return buffer.getvalue()


@pytest.mark.parametrize(
    ("width", "height", "budget"), [(1, 1, 1), (2, 3, 6), (6, 1, 6), (1, 6, 6)]
)
def test_dimensions_within_the_budget_are_accepted(
    width: int, height: int, budget: int
) -> None:
    img_mod.validate_image_dimensions(width, height, max_pixels=budget)


@pytest.mark.parametrize(
    ("width", "height", "budget", "message"),
    [
        (0, 2, 10, "Image dimensions must be positive"),
        (2, 0, 10, "Image dimensions must be positive"),
        (2, 2, 0, "Image pixel budget must be positive"),
        (2, 2, -1, "Image pixel budget must be positive"),
        ("x", 2, 10, "Image dimensions must be finite integers"),
    ],
)
def test_invalid_dimensions_name_their_reason(
    width: object, height: object, budget: int, message: str
) -> None:
    with pytest.raises(ValueError) as caught:
        img_mod.validate_image_dimensions(width, height, max_pixels=budget)

    assert str(caught.value) == message


def test_an_oversized_picture_reports_its_size_and_the_budget() -> None:
    with pytest.raises(img_mod.ImagePixelLimitError) as caught:
        img_mod.validate_image_dimensions(4, 3, max_pixels=11)

    error = caught.value
    assert (error.width, error.height, error.max_pixels) == (4, 3, 11)


def test_a_missing_lanczos_filter_is_reported() -> None:
    with (
        patch.object(Image, "Resampling", None, create=True),
        patch.object(Image, "LANCZOS", None, create=True),
        pytest.raises(AttributeError) as caught,
    ):
        img_mod._resolve_resample_filter()

    assert str(caught.value) == "Pillow installation does not expose a LANCZOS filter"


@pytest.mark.parametrize(
    ("requested", "bound"), [(None, 1920), (0, 1920), (-5, 1920), (1, 1), (7, 7)]
)
def test_the_bounding_box_falls_back_to_the_default(
    requested: int | None, bound: int
) -> None:
    vips = MagicMock(return_value=(b"encoded", "image/webp"))
    with (
        patch.object(img_mod, "VIPS_AVAILABLE", True),
        patch.object(img_mod, "optimize_image_vips", vips),
    ):
        result = img_mod.optimize_image(
            b"payload", max_width=requested, max_height=requested
        )

    assert result == (b"encoded", "image/webp")
    vips.assert_called_once_with(
        b"payload",
        max_width=bound,
        max_height=bound,
        quality=85,
        max_pixels=img_mod.DEFAULT_MAX_IMAGE_PIXELS,
    )


def test_the_fast_path_is_skipped_when_vips_is_not_available() -> None:
    vips = MagicMock()
    with (
        patch.object(img_mod, "VIPS_AVAILABLE", False),
        patch.object(img_mod, "optimize_image_vips", vips),
    ):
        _data, mime = img_mod.optimize_image(_raster("PNG"))

    assert mime == "image/webp"
    vips.assert_not_called()


def test_a_vips_failure_is_reported_before_the_fallback() -> None:
    failure = RuntimeError("no codec")
    with (
        patch.object(img_mod, "VIPS_AVAILABLE", True),
        patch.object(img_mod, "optimize_image_vips", MagicMock(side_effect=failure)),
        captured_log_events(img_mod) as entries,
    ):
        _data, mime = img_mod.optimize_image(_raster("PNG"))

    assert mime == "image/webp"
    assert [
        (entry["log_level"], entry["event"], entry["positional_args"])
        for entry in entries
    ] == [("warning", "pyvips failed, falling back to Pillow: %s", (failure,))]


def test_an_indented_svg_document_is_recognised_without_a_content_type() -> None:
    document = b"  \n<svg><circle/></svg>"

    assert img_mod.optimize_image(document) == (document, "image/svg+xml")


def test_an_unreadable_payload_is_reported_as_invalid() -> None:
    with (
        patch.object(img_mod, "VIPS_AVAILABLE", False),
        pytest.raises(ValueError) as caught,
    ):
        img_mod.optimize_image(b"not an image")

    assert str(caught.value) == "Invalid image data"


@pytest.mark.parametrize(
    ("data", "content_type", "message"),
    [
        (
            b"",
            "image/avif",
            "Unsupported image format for metadata sanitization",
        ),
        (
            _raster("PNG"),
            "image/jpeg",
            "Detected image format does not match its payload",
        ),
        (b"not an image", "image/png", "Invalid image data"),
    ],
)
def test_refused_payloads_name_their_reason(
    data: bytes, content_type: str, message: str
) -> None:
    with pytest.raises(ValueError) as caught:
        img_mod.strip_image_metadata(data, content_type=content_type)

    assert str(caught.value) == message


def test_the_frame_limit_is_inclusive() -> None:
    with patch.object(img_mod, "_MAX_METADATA_SANITIZATION_FRAMES", 2):
        img_mod.strip_image_metadata(_raster("GIF", frames=2), content_type="image/gif")
        with pytest.raises(ValueError) as caught:
            img_mod.strip_image_metadata(
                _raster("GIF", frames=3), content_type="image/gif"
            )

    assert str(caught.value) == "Image frame count exceeds the sanitization limit"


def test_a_decoder_bomb_keeps_the_configured_budget() -> None:
    with (
        patch.object(
            img_mod.Image, "open", side_effect=img_mod.Image.DecompressionBombError
        ),
        pytest.raises(img_mod.ImagePixelLimitError) as caught,
    ):
        img_mod.strip_image_metadata(b"", content_type="image/png", max_pixels=9)

    assert caught.value.max_pixels == 9


@pytest.mark.parametrize("frames", [1, 2])
def test_the_budget_covers_each_frame_and_all_frames_together(frames: int) -> None:
    data = _raster("GIF", frames=frames, size=(3, 2))

    img_mod.strip_image_metadata(data, content_type="image/gif", max_pixels=6 * frames)
    with pytest.raises(img_mod.ImagePixelLimitError):
        img_mod.strip_image_metadata(
            data, content_type="image/gif", max_pixels=6 * frames - 1
        )


def _saved_options(data: bytes, content_type: str) -> dict:
    with patch.object(
        Image.Image, "save", autospec=True, wraps=Image.Image.save
    ) as save:
        img_mod.strip_image_metadata(data, content_type=content_type)
    options = dict(save.call_args.kwargs)
    if "append_images" in options:
        options["append_images"] = len(options["append_images"])
    return options


def test_a_jpeg_is_written_at_high_quality_without_metadata() -> None:
    assert _saved_options(_raster("JPEG"), "image/jpeg") == {
        "format": "JPEG",
        "icc_profile": None,
        "quality": 95,
        "subsampling": 0,
        "exif": b"",
        "xmp": b"",
    }


@pytest.mark.parametrize(
    ("frames", "expected"),
    [
        (1, {"save_all": False, "append_images": 0}),
        (2, {"save_all": True, "append_images": 1}),
    ],
)
def test_a_gif_is_rewritten_frame_by_frame(frames: int, expected: dict) -> None:
    options = {"loop": 3, "duration": 40} if frames > 1 else {}
    saved = _saved_options(_raster("GIF", frames=frames, **options), "image/gif")
    duration = [40, 40] if frames > 1 else 0

    assert saved == expected | {
        "format": "GIF",
        "icc_profile": None,
        "duration": duration,
        "disposal": 2,
        "optimize": False,
    } | ({"loop": 3} if frames > 1 else {})


@pytest.mark.parametrize(("frames", "loop"), [(1, 1), (2, 3)])
def test_a_webp_is_written_losslessly_with_its_loop(frames: int, loop: int) -> None:
    options = {"loop": 3, "duration": 40} if frames > 1 else {}
    data = _raster("WEBP", frames=frames, lossless=True, **options)
    with Image.open(BytesIO(data)) as source:
        info = dict(source.info)

    saved = _saved_options(data, "image/webp")

    assert saved == {
        "format": "WEBP",
        "icc_profile": None,
        "save_all": frames > 1,
        "append_images": frames - 1,
        "duration": [40, 40] if frames > 1 else [0],
        "lossless": True,
        "method": 6,
        "exif": b"",
        "xmp": b"",
        "loop": info.get("loop", 0),
        "background": info.get("background", (0, 0, 0, 0)),
    }


def test_a_still_png_is_written_as_one_frame() -> None:
    assert _saved_options(_raster("PNG"), "image/png") == {
        "format": "PNG",
        "icc_profile": None,
        "save_all": False,
    }


@pytest.mark.parametrize("default_image", [False, True])
def test_an_animated_png_keeps_the_timing_of_its_animation_frames(
    default_image: bool,
) -> None:
    data = _raster(
        "PNG", frames=3, duration=[40, 50, 60], loop=4, default_image=default_image
    )
    with Image.open(BytesIO(data)) as source:
        durations = []
        for index in range(source.n_frames):
            source.seek(index)
            source.load()
            durations.append(source.info.get("duration", 0))
    animated = durations[1:] if default_image else durations

    saved = _saved_options(data, "image/png")

    expected = {
        "format": "PNG",
        "icc_profile": None,
        "save_all": True,
        "append_images": 2,
        "duration": animated,
        "disposal": [0] * len(animated),
        "blend": [0] * len(animated),
        "loop": 4,
    }
    if default_image:
        expected["default_image"] = True
    elif "default_image" in saved:
        expected["default_image"] = False
    assert saved == expected


def test_transparency_is_the_only_frame_value_that_survives() -> None:
    picture = Image.new("P", (2, 2), 0)
    buffer = BytesIO()
    picture.save(buffer, format="PNG", transparency=0, dpi=(300, 300))

    cleaned = img_mod.strip_image_metadata(buffer.getvalue(), content_type="image/png")

    with Image.open(BytesIO(cleaned)) as result:
        assert result.info == {"transparency": 0}
