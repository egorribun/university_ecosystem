import logging
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import pytest

# Keep the optional dependency mock local to each test. Mutmut passes selected
# node IDs as an unordered set; mutating ``sys.modules`` at collection time can
# make ``app.utils.images`` capture this MagicMock instead of the real pyvips
# module when another test module imports it later.
import app.utils.images_vips as iv

mock_pyvips = MagicMock()
mock_pyvips.enums.Size.DOWN = "down"


@pytest.fixture(autouse=True)
def _reset_pyvips_mock():
    # Reset before each test so call counts cover ONLY the current test. The
    # module-level patch is deliberately scoped by pytest rather than installed
    # in sys.modules, keeping unrelated image tests isolated even when mutmut
    # collects an unordered subset of node IDs.
    with (
        patch.object(iv, "pyvips", mock_pyvips),
        patch.object(iv, "VIPS_AVAILABLE", True),
    ):
        mock_pyvips.reset_mock(return_value=True, side_effect=True)
        mock_pyvips.enums.Size.DOWN = (
            "down"  # reset_mock(return_value=True) drops set attrs
        )
        yield


def test_optimize_image_vips_success():
    # Setup mocks
    mock_image = MagicMock()
    mock_pyvips.Image.thumbnail_buffer.return_value = mock_image
    mock_image.autorot.return_value = mock_image
    mock_image.webpsave_buffer.return_value = b"webp-data"

    with patch("app.utils.images_vips.VIPS_AVAILABLE", True):
        res, mime = iv.optimize_image_vips(
            b"input-data", max_width=100, max_height=200, quality=75
        )

        assert res == b"webp-data"
        assert mime == "image/webp"
        mock_pyvips.Image.thumbnail_buffer.assert_called_once_with(
            b"input-data", 100, height=200, size="down"
        )
        mock_image.autorot.assert_called_once()
        mock_image.webpsave_buffer.assert_called_once_with(Q=75, effort=4, strip=True)


def test_optimize_image_vips_failure():
    mock_pyvips.Image.thumbnail_buffer.side_effect = Exception("vips internal error")

    with patch("app.utils.images_vips.VIPS_AVAILABLE", True):
        with pytest.raises(ValueError, match="Failed to process image with pyvips"):
            iv.optimize_image_vips(b"input-data")


def test_get_image_dimensions_vips():
    mock_image = MagicMock()
    mock_image.width = 800
    mock_image.height = 600
    mock_pyvips.Image.new_from_buffer.return_value = mock_image

    with patch("app.utils.images_vips.VIPS_AVAILABLE", True):
        width, height = iv.get_image_dimensions_vips(b"input-data")

        assert width == 800
        assert height == 600
        mock_pyvips.Image.new_from_buffer.assert_called_once_with(b"input-data", "")


def test_vips_not_available():
    import app.utils.images_vips as local_iv

    with patch("app.utils.images_vips.VIPS_AVAILABLE", False):
        with pytest.raises(RuntimeError, match="pyvips is not available"):
            local_iv.optimize_image_vips(b"input-data")

        with pytest.raises(RuntimeError, match="pyvips is not available"):
            local_iv.get_image_dimensions_vips(b"input-data")


def test_vips_pixel_budget_is_checked_before_thumbnail():
    mock_dimensions = MagicMock(width=2, height=2)
    mock_pyvips.Image.new_from_buffer.return_value = mock_dimensions

    with patch("app.utils.images_vips.VIPS_AVAILABLE", True):
        with pytest.raises(ValueError, match="pixel budget"):
            iv.optimize_image_vips(b"input-data", max_pixels=3)

    mock_pyvips.Image.thumbnail_buffer.assert_not_called()


def _logged_messages(caplog: pytest.LogCaptureFixture, level: int) -> list[str]:
    messages: list[str] = []
    for record in caplog.records:
        if record.levelno != level:
            continue
        if isinstance(record.msg, dict) and isinstance(record.msg.get("message"), str):
            messages.append(record.msg["message"])
        else:
            messages.append(record.getMessage())
    return messages


def test_unavailable_pyvips_raises_exact_runtime_error(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(iv, "VIPS_AVAILABLE", False)

    with pytest.raises(RuntimeError) as optimize_exc:
        iv.optimize_image_vips(b"image-bytes")
    assert str(optimize_exc.value) == "pyvips is not available"

    with pytest.raises(RuntimeError) as dims_exc:
        iv.get_image_dimensions_vips(b"image-bytes")
    assert str(dims_exc.value) == "pyvips is not available"


def test_optimize_image_vips_logs_exact_warning_on_processing_failure(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    cause = RuntimeError("decode failed")

    def fail_thumbnail(
        _data: bytes,
        _width: int,
        *,
        height: int,
        size: str,
    ) -> object:
        raise cause

    fake_pyvips = SimpleNamespace(
        Image=SimpleNamespace(thumbnail_buffer=fail_thumbnail),
        enums=SimpleNamespace(Size=SimpleNamespace(DOWN="down")),
    )
    monkeypatch.setattr(iv, "VIPS_AVAILABLE", True)
    monkeypatch.setattr(iv, "pyvips", fake_pyvips)

    with (
        caplog.at_level(logging.WARNING, logger="app.utils.images_vips"),
        pytest.raises(ValueError) as exc_info,
    ):
        iv.optimize_image_vips(b"corrupt")

    assert exc_info.value.__cause__ is cause
    assert str(exc_info.value) == "Failed to process image with pyvips: decode failed"
    assert "pyvips processing failed: [REDACTED]" in _logged_messages(
        caplog, logging.WARNING
    )
