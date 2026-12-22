"""Mutation tests for app.utils.images_vips."""

from __future__ import annotations

import logging
from types import SimpleNamespace

import pytest

from app.utils import images_vips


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
    monkeypatch.setattr(images_vips, "VIPS_AVAILABLE", False)

    with pytest.raises(RuntimeError) as optimize_exc:
        images_vips.optimize_image_vips(b"image-bytes")
    assert str(optimize_exc.value) == "pyvips is not available"

    with pytest.raises(RuntimeError) as dims_exc:
        images_vips.get_image_dimensions_vips(b"image-bytes")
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
    monkeypatch.setattr(images_vips, "VIPS_AVAILABLE", True)
    monkeypatch.setattr(images_vips, "pyvips", fake_pyvips)

    with (
        caplog.at_level(logging.WARNING, logger="app.utils.images_vips"),
        pytest.raises(ValueError) as exc_info,
    ):
        images_vips.optimize_image_vips(b"corrupt")

    assert exc_info.value.__cause__ is cause
    assert str(exc_info.value) == "Failed to process image with pyvips: decode failed"
    assert "pyvips processing failed: [REDACTED]" in _logged_messages(
        caplog, logging.WARNING
    )
