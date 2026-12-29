"""Behaviour tests for image re-encoding limits and metadata sanitization."""

from io import BytesIO
from unittest.mock import MagicMock, patch

import pytest
from PIL import Image

from app.utils import images as images_module


class _OpenedImage:
    """Minimal context-managed Pillow image substitute for boundary tests."""

    def __init__(
        self,
        *,
        image_format: str,
        frames: list[tuple[Image.Image, dict[str, object]]],
        frame_sizes: list[tuple[int, int]] | None = None,
        info: dict[str, object] | None = None,
        is_animated: bool | None = None,
    ) -> None:
        self.format = image_format
        self._frames = frames
        self._frame_sizes = (
            frame_sizes if frame_sizes is not None else [f.size for f, _ in frames]
        )
        self.size = self._frame_sizes[0]
        self.n_frames = len(frames)
        self.info: dict[str, object] = dict(info) if info is not None else {}
        self._base_info: dict[str, object] = dict(self.info)
        self._index = 0
        if is_animated is not None:
            self.is_animated = is_animated

    def __enter__(self) -> _OpenedImage:
        return self

    def __exit__(
        self,
        exc_type: type[BaseException] | None,
        exc: BaseException | None,
        tb: object,
    ) -> None:
        return None

    def seek(self, frame_index: int) -> None:
        self._index = frame_index
        self.info = dict(self._base_info)
        self.size = self._frame_sizes[frame_index]

    def copy(self) -> Image.Image:
        frame, frame_info = self._frames[self._index]
        self.info.update(frame_info)
        return frame.copy()


def _make_gif(
    *,
    frames: int,
    size: tuple[int, int] = (3, 2),
    duration: int | list[int] | None = None,
    loop: int | None = None,
) -> bytes:
    colors = [(220, 40, 40), (40, 180, 60), (40, 80, 220)]
    images = [Image.new("RGB", size, colors[i % len(colors)]) for i in range(frames)]
    buffer = BytesIO()
    options: dict[str, object] = {}
    if frames > 1:
        options["save_all"] = True
        options["append_images"] = images[1:]
    if duration is not None:
        options["duration"] = duration
    if loop is not None:
        options["loop"] = loop
    images[0].save(buffer, format="GIF", **options)
    return buffer.getvalue()


@pytest.mark.parametrize(
    ("requested_width", "requested_height", "expected_width", "expected_height"),
    [
        (None, 320, 1920, 320),
        (0, 320, 1920, 320),
        (-10, 320, 1920, 320),
        ("0", 320, 1920, 320),
        (0.5, 320, 1920, 320),
        (1, 320, 1, 320),
        (640, 320, 640, 320),
        (480, None, 480, 1920),
        (480, 0, 480, 1920),
        (480, -5, 480, 1920),
        (480, "0", 480, 1920),
        (480, 0.5, 480, 1920),
        (480, 1, 480, 1),
        (480, 360, 480, 360),
    ],
)
def test_optimize_image_resolves_bounding_box_defaults(
    requested_width: object,
    requested_height: object,
    expected_width: int,
    expected_height: int,
) -> None:
    """Missing, non-positive, or zero-coerced bounds fall back to 1920 per axis."""
    vips_optimizer = MagicMock(return_value=(b"webp-bytes", "image/webp"))
    with (
        patch.object(images_module, "VIPS_AVAILABLE", True),
        patch.object(images_module, "optimize_image_vips", vips_optimizer),
    ):
        result = images_module.optimize_image(
            b"raw-image",
            max_width=requested_width,
            max_height=requested_height,
        )

    assert result == (b"webp-bytes", "image/webp")
    vips_optimizer.assert_called_once_with(
        b"raw-image",
        max_width=expected_width,
        max_height=expected_height,
        quality=85,
        max_pixels=25_000_000,
    )


def test_strip_image_metadata_reports_single_frame_over_budget() -> None:
    """A frame exceeding the caller budget fails on its own dimensions."""
    gif_bytes = _make_gif(frames=1, size=(3, 2))

    with pytest.raises(images_module.ImagePixelLimitError) as exc_info:
        images_module.strip_image_metadata(
            gif_bytes, content_type="image/gif", max_pixels=5
        )

    err = exc_info.value
    assert (err.width, err.height, err.max_pixels) == (3, 2, 5)
    assert str(err) == "image dimensions 3x2 exceed pixel budget of 5"


def test_strip_image_metadata_reports_cumulative_area_over_budget() -> None:
    """Frames that fit individually still fail when their combined area exceeds budget."""
    gif_bytes = _make_gif(frames=2, size=(3, 2), duration=[40, 60])

    with pytest.raises(images_module.ImagePixelLimitError) as exc_info:
        images_module.strip_image_metadata(
            gif_bytes, content_type="image/gif", max_pixels=11
        )

    err = exc_info.value
    assert (err.width, err.height, err.max_pixels) == (12, 1, 11)
    assert str(err) == "image dimensions 12x1 exceed pixel budget of 11"


def test_strip_image_metadata_reports_later_frame_over_budget() -> None:
    """A later frame above the caller budget fails with that frame's dimensions."""
    opened = _OpenedImage(
        image_format="PNG",
        frames=[
            (Image.new("RGB", (3, 2), "red"), {}),
            (Image.new("RGB", (4, 3), "blue"), {}),
        ],
        frame_sizes=[(3, 2), (4, 3)],
        info={},
    )

    with (
        patch.object(images_module.Image, "open", return_value=opened),
        pytest.raises(images_module.ImagePixelLimitError) as exc_info,
    ):
        images_module.strip_image_metadata(
            b"placeholder", content_type="image/png", max_pixels=11
        )

    err = exc_info.value
    assert (err.width, err.height, err.max_pixels) == (4, 3, 11)
    assert str(err) == "image dimensions 4x3 exceed pixel budget of 11"


def test_strip_image_metadata_allows_frame_above_default_when_budget_permits() -> None:
    """Per-frame validation uses the caller budget rather than the 25M default."""
    opened = _OpenedImage(
        image_format="PNG",
        frames=[(Image.new("RGB", (1, 1), "red"), {})],
        frame_sizes=[(6000, 5000)],
        info={},
    )

    with patch.object(images_module.Image, "open", return_value=opened):
        cleaned = images_module.strip_image_metadata(
            b"placeholder", content_type="image/png", max_pixels=30_000_000
        )

    with Image.open(BytesIO(cleaned)) as decoded:
        assert decoded.format == "PNG"
        assert decoded.size == (1, 1)


def test_strip_image_metadata_converts_single_gif_frame_to_rgba() -> None:
    """Opaque palette GIF frames are re-encoded from RGBA with empty frame info."""
    gif_bytes = _make_gif(frames=1, size=(3, 2))

    with patch.object(
        Image.Image, "save", autospec=True, wraps=Image.Image.save
    ) as save_spy:
        cleaned = images_module.strip_image_metadata(
            gif_bytes, content_type="image/gif"
        )

    assert save_spy.call_count == 1
    primary_frame = save_spy.call_args.args[0]
    save_options = dict(save_spy.call_args.kwargs)
    extra_frames = save_options.pop("append_images")
    assert primary_frame.mode == "RGBA"
    assert primary_frame.info == {}
    assert extra_frames == []
    assert save_options == {
        "format": "GIF",
        "icc_profile": None,
        "save_all": False,
        "duration": 0,
        "disposal": 2,
        "optimize": False,
    }
    with Image.open(BytesIO(cleaned)) as decoded:
        assert decoded.format == "GIF"
        assert decoded.size == (3, 2)


def test_strip_image_metadata_converts_animated_gif_frames_to_rgba() -> None:
    """Animated GIF re-encoding converts every frame to RGBA and preserves loop."""
    gif_bytes = _make_gif(frames=2, size=(3, 2), duration=[40, 60], loop=2)

    with patch.object(
        Image.Image, "save", autospec=True, wraps=Image.Image.save
    ) as save_spy:
        cleaned = images_module.strip_image_metadata(
            gif_bytes, content_type="image/gif"
        )

    assert save_spy.call_count == 1
    primary_frame = save_spy.call_args.args[0]
    save_options = dict(save_spy.call_args.kwargs)
    extra_frames = save_options.pop("append_images")
    assert primary_frame.mode == "RGBA"
    assert primary_frame.info == {}
    assert [frame.mode for frame in extra_frames] == ["RGBA"]
    assert [frame.info for frame in extra_frames] == [{}]
    assert save_options == {
        "format": "GIF",
        "icc_profile": None,
        "save_all": True,
        "duration": [40, 60],
        "disposal": 2,
        "optimize": False,
        "loop": 2,
    }
    with Image.open(BytesIO(cleaned)) as decoded:
        assert decoded.format == "GIF"
        assert decoded.size == (3, 2)
        assert decoded.n_frames == 2
        assert decoded.info["loop"] == 2


def test_strip_image_metadata_preserves_gif_transparency() -> None:
    """Transparent GIF pixels stay transparent after RGBA re-encoding."""
    with Image.new("RGBA", (2, 2), (0, 0, 0, 0)) as source:
        source.putpixel((1, 0), (255, 0, 0, 255))
        source.putpixel((0, 1), (255, 0, 0, 255))
        source.putpixel((1, 1), (255, 0, 0, 255))
        buffer = BytesIO()
        source.save(buffer, format="GIF")
        gif_bytes = buffer.getvalue()

    cleaned = images_module.strip_image_metadata(gif_bytes, content_type="image/gif")

    with Image.open(BytesIO(cleaned)) as decoded:
        assert decoded.format == "GIF"
        assert decoded.size == (2, 2)
        with decoded.convert("RGBA") as rgba:
            assert rgba.getpixel((0, 0))[3] == 0
            assert rgba.getpixel((1, 0)) == (255, 0, 0, 255)


def test_strip_image_metadata_webp_defaults_when_optional_info_absent() -> None:
    """WebP re-encoding defaults loop to 0 and background to transparent black."""
    opened = _OpenedImage(
        image_format="WEBP",
        frames=[(Image.new("RGB", (3, 2), "red"), {})],
        info={},
    )

    with (
        patch.object(images_module.Image, "open", return_value=opened),
        patch.object(
            Image.Image, "save", autospec=True, wraps=Image.Image.save
        ) as save_spy,
    ):
        cleaned = images_module.strip_image_metadata(
            b"placeholder", content_type="image/webp"
        )

    assert save_spy.call_count == 1
    save_options = dict(save_spy.call_args.kwargs)
    extra_frames = save_options.pop("append_images")
    assert extra_frames == []
    assert save_options == {
        "format": "WEBP",
        "icc_profile": None,
        "save_all": False,
        "duration": [0],
        "lossless": False,
        "quality": 85,
        "method": 6,
        "exif": b"",
        "xmp": b"",
        "loop": 0,
        "background": (0, 0, 0, 0),
    }
    with Image.open(BytesIO(cleaned)) as decoded:
        assert decoded.format == "WEBP"
        assert decoded.size == (3, 2)


def test_strip_image_metadata_webp_preserves_explicit_animation_info() -> None:
    """WebP re-encoding forwards source loop, background, and per-frame timings."""
    opened = _OpenedImage(
        image_format="WEBP",
        frames=[
            (Image.new("RGB", (3, 2), "red"), {"duration": 25}),
            (Image.new("RGB", (3, 2), "blue"), {"duration": 55}),
        ],
        info={"loop": 5, "background": (10, 20, 30, 255)},
    )

    with (
        patch.object(images_module.Image, "open", return_value=opened),
        patch.object(
            Image.Image, "save", autospec=True, wraps=Image.Image.save
        ) as save_spy,
    ):
        cleaned = images_module.strip_image_metadata(
            b"placeholder", content_type="image/webp"
        )

    assert save_spy.call_count == 1
    save_options = dict(save_spy.call_args.kwargs)
    extra_frames = save_options.pop("append_images")
    assert len(extra_frames) == 1
    assert save_options == {
        "format": "WEBP",
        "icc_profile": None,
        "save_all": True,
        "duration": [25, 55],
        "lossless": False,
        "quality": 85,
        "method": 6,
        "exif": b"",
        "xmp": b"",
        "loop": 5,
        "background": (10, 20, 30, 255),
    }
    with Image.open(BytesIO(cleaned)) as decoded:
        assert decoded.format == "WEBP"
        assert decoded.size == (3, 2)
        assert decoded.n_frames == 2
        assert decoded.info["loop"] == 5


def test_strip_image_metadata_webp_preserves_lossless_container_without_quality() -> (
    None
):
    """Lossless VP8L WebP input stays lossless without forcing a lossy quality."""
    opened = _OpenedImage(
        image_format="WEBP",
        frames=[
            (Image.new("RGB", (3, 2), "red"), {"duration": 25}),
            (Image.new("RGB", (3, 2), "blue"), {"duration": 55}),
        ],
        info={"loop": 5, "background": (10, 20, 30, 255)},
    )
    lossless_container = (
        b"RIFF"
        + (16).to_bytes(4, "little")
        + b"WEBPVP8L"
        + (4).to_bytes(4, "little")
        + b"data"
    )

    with (
        patch.object(images_module.Image, "open", return_value=opened),
        patch.object(
            Image.Image, "save", autospec=True, wraps=Image.Image.save
        ) as save_spy,
    ):
        cleaned = images_module.strip_image_metadata(
            lossless_container, content_type="image/webp"
        )

    assert save_spy.call_count == 1
    save_options = dict(save_spy.call_args.kwargs)
    extra_frames = save_options.pop("append_images")
    assert len(extra_frames) == 1
    assert save_options == {
        "format": "WEBP",
        "icc_profile": None,
        "save_all": True,
        "duration": [25, 55],
        "lossless": True,
        "method": 6,
        "exif": b"",
        "xmp": b"",
        "loop": 5,
        "background": (10, 20, 30, 255),
    }
    assert "quality" not in save_options
    with Image.open(BytesIO(cleaned)) as decoded:
        assert decoded.format == "WEBP"
        assert decoded.size == (3, 2)
        assert decoded.n_frames == 2
        assert decoded.info["loop"] == 5


@pytest.mark.parametrize(
    ("frame_count", "is_animated", "expected_options", "expected_extra_count"),
    [
        (
            1,
            True,
            {
                "format": "PNG",
                "icc_profile": None,
                "save_all": True,
                "duration": [35],
                "disposal": [0],
                "blend": [0],
                "loop": 0,
            },
            0,
        ),
        (
            2,
            False,
            {
                "format": "PNG",
                "icc_profile": None,
                "save_all": False,
            },
            None,
        ),
        (
            1,
            None,
            {
                "format": "PNG",
                "icc_profile": None,
                "save_all": False,
            },
            None,
        ),
        (
            2,
            None,
            {
                "format": "PNG",
                "icc_profile": None,
                "save_all": True,
                "duration": [35, 75],
                "disposal": [0, 0],
                "blend": [0, 0],
                "loop": 0,
            },
            1,
        ),
    ],
)
def test_strip_image_metadata_png_animation_flag_and_loop_default(
    frame_count: int,
    is_animated: bool | None,
    expected_options: dict[str, object],
    expected_extra_count: int | None,
) -> None:
    """PNG respects is_animated when present, falls back to frame_count > 1, and defaults loop to 0."""
    frame_specs: list[tuple[Image.Image, dict[str, object]]] = [
        (Image.new("RGB", (3, 2), "red"), {"duration": 35}),
        (Image.new("RGB", (3, 2), "blue"), {"duration": 75}),
    ]
    opened = _OpenedImage(
        image_format="PNG",
        frames=frame_specs[:frame_count],
        info={},
        is_animated=is_animated,
    )
    assert hasattr(opened, "is_animated") is (is_animated is not None)

    with (
        patch.object(images_module.Image, "open", return_value=opened),
        patch.object(
            Image.Image, "save", autospec=True, wraps=Image.Image.save
        ) as save_spy,
    ):
        cleaned = images_module.strip_image_metadata(
            b"placeholder", content_type="image/png"
        )

    assert save_spy.call_count == 1
    save_options = dict(save_spy.call_args.kwargs)
    if expected_extra_count is not None:
        extra_frames = save_options.pop("append_images")
        assert len(extra_frames) == expected_extra_count
    assert save_options == expected_options
    with Image.open(BytesIO(cleaned)) as decoded:
        assert decoded.format == "PNG"
        assert decoded.size == (3, 2)
        if expected_extra_count == 1:
            assert decoded.n_frames == 2


def test_strip_image_metadata_applies_jpeg_orientation_and_drops_exif() -> None:
    """JPEG metadata stripping applies EXIF orientation to pixels before clearing EXIF."""
    with Image.new("RGB", (4, 2), (10, 20, 200)) as source:
        exif = source.getexif()
        exif[274] = 6
        buffer = BytesIO()
        source.save(buffer, format="JPEG", exif=exif)
        jpeg_bytes = buffer.getvalue()

    cleaned = images_module.strip_image_metadata(jpeg_bytes, content_type="image/jpeg")

    with Image.open(BytesIO(cleaned)) as decoded:
        assert decoded.format == "JPEG"
        assert decoded.size == (2, 4)
        assert "exif" not in decoded.info
        assert len(decoded.getexif()) == 0
