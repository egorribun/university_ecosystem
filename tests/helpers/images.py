"""Small valid pictures for upload tests."""

from __future__ import annotations

import io
import struct
import zlib

from fastapi import UploadFile
from starlette.datastructures import Headers


def valid_png_bytes() -> bytes:
    """Return a minimal valid 1x1 RGB PNG image."""

    def chunk(chunk_type: bytes, data: bytes) -> bytes:
        crc = zlib.crc32(chunk_type + data) & 0xFFFFFFFF
        return struct.pack(">I", len(data)) + chunk_type + data + struct.pack(">I", crc)

    ihdr = struct.pack(">IIBBBBB", 1, 1, 8, 2, 0, 0, 0)
    idat = zlib.compress(b"\x00\xff\x00\x00")
    return (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", ihdr)
        + chunk(b"IDAT", idat)
        + chunk(b"IEND", b"")
    )


def png_upload(data: bytes, filename: str = "image.png") -> UploadFile:
    return UploadFile(
        filename=filename,
        file=io.BytesIO(data),
        size=len(data),
        headers=Headers({"content-type": "image/png"}),
    )
