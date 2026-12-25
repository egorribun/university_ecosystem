"""The rendered image cache, the source size limit and the encoder thread."""

import base64
import binascii
import contextvars
import io
import json
import threading
from unittest.mock import AsyncMock, patch

import pytest
from PIL import Image

from app.services import image_proxy
from app.services.storage import StorageBackend

# The stored entry of avatars/a.png rendered as WebP at width 2.
_STORED_KEY = (
    "image_proxy:4215d58e0050cfe85154bf2918e1fd44b4360ce5db537ed21315d023e97cea84"
)


class _DictCache:
    """The three Redis calls the proxy makes, over a plain dictionary."""

    def __init__(self) -> None:
        self.entries: dict[str, bytes] = {}
        self.lifetimes: dict[str, int] = {}

    async def get(self, key: str) -> bytes | None:
        return self.entries.get(key)

    async def set(self, key: str, value: bytes, ex: int) -> None:
        self.entries[key] = value
        self.lifetimes[key] = ex

    async def delete(self, key: str) -> None:
        self.entries.pop(key, None)


def _png() -> bytes:
    buffer = io.BytesIO()
    Image.new("RGB", (4, 4)).save(buffer, format="PNG")
    return buffer.getvalue()


def _storage(data: bytes) -> AsyncMock:
    backend = AsyncMock(spec=StorageBackend)
    backend.exists.return_value = True
    backend.read_file.return_value = data
    return backend


async def test_a_rendered_image_is_stored_for_a_day_and_served_from_the_store():
    cache = _DictCache()
    backend = _storage(_png())

    with patch("app.deps.cache.get_cache_client", return_value=cache):
        rendered = await image_proxy.get_transformed_image(
            backend, "avatars/a.png", width=2, format_preference="webp"
        )
        repeated = await image_proxy.get_transformed_image(
            backend, "avatars/a.png", width=2, format_preference="webp"
        )

    assert rendered[1] == "image/webp"
    assert repeated == rendered
    assert cache.lifetimes == {_STORED_KEY: 86400}
    backend.read_file.assert_awaited_once()


async def test_a_stored_entry_with_stray_characters_is_replaced_by_a_fresh_one():
    encoded = base64.b64encode(_png()).decode()
    cache = _DictCache()
    cache.entries[_STORED_KEY] = json.dumps(
        {"d": f"{encoded[:8]}!{encoded[8:]}", "m": "image/png"}
    ).encode()
    deleted: list[str] = []
    remove = cache.delete

    async def record_delete(entry: str) -> None:
        deleted.append(entry)
        await remove(entry)

    cache.delete = record_delete
    backend = _storage(_png())

    with patch("app.deps.cache.get_cache_client", return_value=cache):
        result = await image_proxy.get_transformed_image(
            backend, "avatars/a.png", width=2, format_preference="webp"
        )

    assert result[1] == "image/webp"
    assert deleted == [_STORED_KEY]
    backend.read_file.assert_awaited_once()


def test_a_stored_entry_is_decoded_strictly():
    with pytest.raises(binascii.Error):
        image_proxy._cache_decode(b'{"d": "aGVs!bG8=", "m": "image/png"}')


async def test_a_source_of_exactly_the_size_limit_is_read():
    backend = _storage(b"12345")

    assert (
        await image_proxy._fetch_source_bytes(backend, "a.png", max_bytes=5) == b"12345"
    )
    with pytest.raises(ValueError):
        await image_proxy._fetch_source_bytes(backend, "a.png", max_bytes=4)


def test_a_one_character_path_is_kept():
    assert image_proxy._sanitize_path_input("a") == "a"


def test_a_bare_drive_letter_is_refused():
    with pytest.raises(ValueError):
        image_proxy._sanitize_path_input("C:")


async def test_an_image_is_encoded_on_a_named_thread_in_the_callers_context():
    caller = contextvars.ContextVar("caller", default="unset")
    caller.set("request")
    seen: list[tuple[str, str]] = []
    encode = image_proxy._process_image

    def record_thread(*args):
        seen.append((threading.current_thread().name, caller.get()))
        return encode(*args)

    with (
        patch("app.deps.cache.get_cache_client", return_value=_DictCache()),
        patch.object(image_proxy, "_process_image", record_thread),
        patch.object(
            image_proxy,
            "_image_transform_runtime",
            image_proxy._ImageTransformRuntime(1),
        ),
    ):
        await image_proxy.get_transformed_image(
            _storage(_png()), "avatars/a.png", width=2, format_preference="webp"
        )
        image_proxy._image_transform_runtime.executor.shutdown(wait=True)

    [(thread_name, context_value)] = seen
    assert thread_name.startswith("image_transform_")
    assert context_value == "request"


@pytest.mark.parametrize(
    ("path", "message"),
    [
        ("%" + "25" * 9 + "41", "Path URL encoding depth exceeded"),
        ("a\x00b", "Null byte in path not allowed"),
        ("a/../b", "Path traversal detected: '..' not allowed"),
        ("C:/b", "Windows absolute path not allowed"),
        ("a\\b", "Backslash in path not allowed"),
    ],
    ids=["depth", "null-byte", "traversal", "drive", "backslash"],
)
def test_a_refused_path_names_the_reason(path, message):
    with pytest.raises(ValueError) as refused:
        image_proxy._sanitize_path_input(path)

    assert str(refused.value) == message


def test_a_stored_entry_that_is_no_object_is_refused_by_that_reason():
    with pytest.raises(ValueError) as refused:
        image_proxy._cache_decode(b"[1]")

    assert str(refused.value) == "Invalid cached image payload"
