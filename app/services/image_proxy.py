import asyncio
import base64
import contextvars
import hashlib
import json
import os
import threading
import weakref
from concurrent.futures import Future, ThreadPoolExecutor
from functools import partial
from io import BytesIO
from pathlib import Path, PurePosixPath
from typing import Literal
from urllib.parse import unquote

from PIL import Image
from redis.exceptions import RedisError

from app.core.config import settings
from app.core.logging import get_logger
from app.services.storage import S3Storage, StorageBackend
from app.utils.images import (
    ImagePixelLimitError,
    _resolve_resample_filter,
    validate_image_dimensions,
)

try:
    import pillow_avif  # registers AVIF handler with Pillow

    del pillow_avif
except ImportError:
    pass

logger = get_logger(__name__)


# Redis cache payloads are JSON with base64 image bytes. Unlike pickle, JSON
# cannot execute code on deserialization, so a compromised Redis cannot
# achieve RCE. (RZ-1: audit 2026-02-26)
def _cache_encode(data: bytes, mime: str) -> bytes:
    return json.dumps({"d": base64.b64encode(data).decode(), "m": mime}).encode()


def _cache_decode(payload: bytes) -> tuple[bytes, str]:
    obj = json.loads(payload)
    if not isinstance(obj, dict):
        raise ValueError("Invalid cached image payload")
    return base64.b64decode(obj["d"], validate=True), str(obj["m"])


# Bound retained transformed bytes to one day. User media is revalidated on
# every cache hit, but expired entries should not linger in Redis for a week.
_CACHE_TTL = 24 * 60 * 60
_MAX_SOURCE_IMAGE_BYTES = 50 * 1024 * 1024
_MAX_PATH_UNQUOTE_ITERATIONS = 8


class _ImageTransformRuntime:
    """Bound physical encoders per process and admission per event loop."""

    def __init__(self, limit: int) -> None:
        self.limit = limit
        self.executor = ThreadPoolExecutor(
            max_workers=limit, thread_name_prefix="image_transform"
        )
        self._lock = threading.Lock()
        self._slots: weakref.WeakKeyDictionary[
            asyncio.AbstractEventLoop, weakref.ReferenceType[asyncio.Semaphore]
        ] = weakref.WeakKeyDictionary()
        self._original_slots: weakref.WeakKeyDictionary[
            asyncio.AbstractEventLoop, weakref.ReferenceType[asyncio.Semaphore]
        ] = weakref.WeakKeyDictionary()

    def _slots_for_loop(
        self,
        table: weakref.WeakKeyDictionary[
            asyncio.AbstractEventLoop, weakref.ReferenceType[asyncio.Semaphore]
        ],
    ) -> asyncio.Semaphore:
        loop = asyncio.get_running_loop()
        with self._lock:
            reference = table.get(loop)
            slots = reference() if reference is not None else None
            if slots is None:
                slots = asyncio.Semaphore(self.limit)
                # A strong semaphore value can retain its bound loop through
                # asyncio internals. Weak references allow closed loops to die.
                table[loop] = weakref.ref(slots)
            return slots

    def slots_for_running_loop(self) -> asyncio.Semaphore:
        return self._slots_for_loop(self._slots)

    def original_slots_for_running_loop(self) -> asyncio.Semaphore:
        return self._slots_for_loop(self._original_slots)


_image_transform_runtime = _ImageTransformRuntime(
    settings.storage.image_proxy_max_concurrency
)


def _reset_image_transform_capacity_after_fork() -> None:
    """Discard inherited locks, loop primitives and pool in a forked worker."""
    global _image_transform_runtime
    _image_transform_runtime = _ImageTransformRuntime(
        settings.storage.image_proxy_max_concurrency
    )


if hasattr(os, "register_at_fork"):
    os.register_at_fork(after_in_child=_reset_image_transform_capacity_after_fork)


def _release_image_slot(
    loop: asyncio.AbstractEventLoop,
    slots: asyncio.Semaphore,
    future: Future[tuple[bytes, str]],
) -> None:
    try:
        # The concurrent future completes only once the function has finished,
        # or when the executor cancels it before it starts.
        loop.call_soon_threadsafe(slots.release)
    except RuntimeError:
        # A closed loop has no live waiters to wake and owns no future requests.
        pass


def _configured_image_max_pixels() -> int:
    """Return the bounded image pixel budget used by proxy transformations."""
    from app.utils.images import DEFAULT_MAX_IMAGE_PIXELS

    configured = getattr(settings, "image_max_pixels", None)
    if configured is None:
        return DEFAULT_MAX_IMAGE_PIXELS
    # ``StorageSettings`` validates this field as an integer.  Keep the
    # defensive fallback for lightweight test/config objects without using a
    # runtime-no-op typing cast that can hide invalid values.
    if not isinstance(configured, int) or configured == 0:
        return DEFAULT_MAX_IMAGE_PIXELS
    return configured


def _validate_image_payload(data: bytes, *, max_pixels: int) -> None:
    """Validate raster dimensions without turning malformed legacy bytes into 500s."""
    try:
        with Image.open(BytesIO(data)) as image:
            validate_image_dimensions(*image.size, max_pixels=max_pixels)
    except ImagePixelLimitError:
        raise
    except Image.DecompressionBombError as exc:
        raise ImagePixelLimitError.from_decompression_bomb(max_pixels) from exc
    except OSError:
        # Existing proxy behavior maps corrupt/missing image data to a safe
        # fallback/404.  The explicit pixel-limit error remains fail-closed.
        return


async def get_transformed_image(
    backend: StorageBackend,
    path: str,
    width: int | None = None,
    format_preference: Literal["avif", "webp", "original"] = "original",
) -> tuple[bytes, str]:
    """
    Fetch image from backend, transform it (resize, re-encode), and return bytes + mime.
    Transformed images are cached in Redis when available.
    """

    # Construct a cache key based on path, width, and format
    cache_key = hashlib.sha256(
        f"{path}:{width}:{format_preference}".encode()
    ).hexdigest()
    redis_key = f"image_proxy:{cache_key}"

    try:
        from app.deps.cache import get_cache_client

        redis_client = await get_cache_client()
        cached_payload = await redis_client.get(redis_key)
        if cached_payload:
            # A deleted user image must not remain publicly retrievable merely
            # because its transformed bytes are still present in Redis.
            source_path = _backend_source_path(backend, path)
            if " " in source_path or not await backend.exists(source_path):
                try:
                    await redis_client.delete(redis_key)
                except (
                    RedisError,
                    ConnectionError,
                    TimeoutError,
                    OSError,
                    RuntimeError,
                ) as exc:  # RZ-22-01
                    logger.warning("Redis stale image eviction failed: %s", exc)
                if " " not in source_path:
                    raise ValueError(f"Could not load image: {path}")
                # A space alias can resolve to two different objects. Re-fetch
                # it below rather than letting either candidate's existence
                # authorize cached bytes from a deleted original or fallback.
            else:
                # Safe JSON deserialization — no code execution risk.
                try:
                    data, mime = _cache_decode(cached_payload)
                    _validate_image_payload(
                        data, max_pixels=_configured_image_max_pixels()
                    )
                except ImagePixelLimitError:
                    raise
                except (ValueError, KeyError, TypeError) as exc:
                    logger.warning(
                        "Redis cached image payload corrupt (%s)", type(exc).__name__
                    )
                    try:
                        await redis_client.delete(redis_key)
                    except (
                        RedisError,
                        ConnectionError,
                        TimeoutError,
                        OSError,
                        RuntimeError,
                    ) as d_exc:  # RZ-22-01
                        logger.warning("Redis corrupt image eviction failed: %s", d_exc)
                else:
                    return data, mime
    except (
        RedisError,
        ConnectionError,
        TimeoutError,
        OSError,
        RuntimeError,
    ) as exc:  # RZ-22-01
        # RZ-20-04: Narrowed from bare Exception — Redis unavailability.
        logger.warning("Redis cache read failed (%s)", type(exc).__name__)
    needs_transform = format_preference != "original" or width is not None
    runtime = _image_transform_runtime
    # Wait before reading: queued requests must not retain image bytes.
    slots = (
        runtime.slots_for_running_loop()
        if needs_transform
        else runtime.original_slots_for_running_loop()
    )
    await slots.acquire()

    handed_to_worker = False
    try:
        try:
            source_bytes = await _fetch_source_bytes(backend, path)
        except (FileNotFoundError, OSError, ConnectionError) as exc:
            # RZ-20-04: Narrowed — storage backend I/O errors.
            logger.error("Failed to fetch source image (%s)", type(exc).__name__)
            raise ValueError(f"Could not load image: {path}") from exc

        if not needs_transform:
            # No transformation is needed, but original mode still cannot
            # bypass the application-level decompression/resource boundary.
            _validate_image_payload(
                source_bytes,
                max_pixels=_configured_image_max_pixels(),
            )
            return source_bytes, _guess_mime(path)

        # Submit synchronously before yielding so cancellation cannot remove a
        # job without transferring its permit. Preserve to_thread's context.
        context = contextvars.copy_context()
        worker = runtime.executor.submit(
            context.run,
            _process_image,
            source_bytes,
            width,
            format_preference,
            _configured_image_max_pixels(),
        )
        handed_to_worker = True
        worker.add_done_callback(
            partial(_release_image_slot, asyncio.get_running_loop(), slots)
        )
    finally:
        if not handed_to_worker:
            slots.release()

    try:
        transformed_data, mime = await asyncio.wrap_future(worker)

        try:
            # Cache the result via Redis
            from app.deps.cache import get_cache_client

            redis_client = await get_cache_client()
            payload = _cache_encode(transformed_data, mime)
            await redis_client.set(redis_key, payload, ex=_CACHE_TTL)
        except (
            RedisError,
            ConnectionError,
            TimeoutError,
            OSError,
            RuntimeError,
        ) as exc:  # RZ-22-01
            # RZ-20-04: Narrowed — Redis write failure is non-fatal.
            logger.warning("Redis cache write failed (%s)", type(exc).__name__)

        return transformed_data, mime

    except ImagePixelLimitError:
        raise
    except (OSError, ValueError) as exc:
        # RZ-20-04: Narrowed — PIL/image transformation errors.
        logger.error("Failed to transform image (%s)", type(exc).__name__)
        return source_bytes, _guess_mime(path)


async def _fetch_source_bytes(
    backend: StorageBackend,
    path: str,
    *,
    max_bytes: int = _MAX_SOURCE_IMAGE_BYTES,
) -> bytes:
    """Read source bytes from backend.

    RZ-2 (audit 2026-03-05): Uses the abstract backend.read_file() method
    instead of branching on implementation types. This preserves SRP and
    eliminates brittle hacks involving internal client access.
    """
    normalized_path = _backend_source_path(backend, path)

    try:
        data = await backend.read_file(normalized_path, max_bytes=max_bytes)
    except FileNotFoundError:
        # Fallback for potential space/underscore mismatch
        if " " in normalized_path:
            underscored = normalized_path.replace(" ", "_")
            data = await backend.read_file(underscored, max_bytes=max_bytes)
        else:
            raise
    if len(data) > max_bytes:
        raise ValueError(f"Source image exceeds maximum size ({max_bytes} bytes)")
    return data


def _backend_source_path(backend: StorageBackend, path: str) -> str:
    """Use a raw key for S3, preserving StaticFS's public-prefix URL contract."""
    key = _sanitize_path_input(path).lstrip("/")
    return key if isinstance(backend, S3Storage) else f"/{key}"


def _sanitize_path_input(path: str) -> str:
    """Validate and sanitize user-provided path input.

    FILE-1 (audit 2026-03): The previous implementation only caught `//`
    double-slash absolute paths and did NOT URL-decode before checking, so
    `%2fetc%2fpasswd` and `/etc/passwd` both bypassed the guard.

    New strategy:
    1. URL-decode the raw input first (catches %2e%2e, %2f, %00, etc.)
    2. Reject null bytes (only possible in the raw form or decoded form)
    3. Use PurePosixPath to normalize and detect traversal beyond root
    4. Block any path whose normalized form is absolute or contains `..`
       components even after normalization

    Returns the cleaned relative path string.
    Raises ValueError if the path is malicious.
    """
    # Step 1: URL-decode iteratively (bounded) to catch multi-encoded sequences
    decoded = path
    for _ in range(_MAX_PATH_UNQUOTE_ITERATIONS):
        prev = decoded
        decoded = unquote(decoded)
        if decoded == prev:
            break
    else:
        if unquote(decoded) != decoded:
            raise ValueError("Path URL encoding depth exceeded")

    # Step 2: Block null bytes in both raw and decoded forms
    if "\x00" in path or "\x00" in decoded:
        raise ValueError("Null byte in path not allowed")

    # Step 3: Normalize via PurePosixPath (handles ., .., redundant slashes)
    try:
        normalized = PurePosixPath(decoded)
    except (TypeError, ValueError) as exc:
        # RZ-20-04: Narrowed — PurePosixPath parsing errors.
        raise ValueError(f"Invalid path: {exc}") from exc

    # Step 4: Reject paths that contain `..` components.
    # Absolute URL paths like /static/... are allowed — _validate_path_within_base
    # enforces the filesystem boundary as a second-line defence.
    # PurePosixPath.parts includes '..' literally (no filesystem resolution).
    for part in normalized.parts:
        if part == "..":
            raise ValueError("Path traversal detected: '..' not allowed")

    # Step 6: Block Windows absolute paths (C:\...) in the decoded form
    if len(decoded) > 1 and decoded[1] == ":":
        raise ValueError("Windows absolute path not allowed")

    # Step 7: Block backslashes in both raw and decoded forms
    if "\\" in path or "\\" in decoded:
        raise ValueError("Backslash in path not allowed")

    # Return the raw (but decoded) path — the caller's _validate_path_within_base
    # does a full .resolve() + relative_to() check as a second line of defence.
    return decoded


def _validate_path_within_base(base_dir: Path, rel_path: Path) -> Path:
    """
    Validate that the resolved path stays within base_dir.
    Prevents path traversal attacks (e.g., using '../' to escape).
    """
    # Resolve to absolute path to handle any '..' or '.' in the path
    # Safe: input is pre-validated by _sanitize_path_input (no "..", null bytes, etc.)
    full_path = (base_dir / rel_path).resolve()  # lgtm[py/path-injection]
    base_resolved = base_dir.resolve()

    # Check that the resolved path is within the base directory
    try:
        full_path.relative_to(base_resolved)
    except ValueError as exc:
        raise ValueError(f"Path traversal attempt detected: {rel_path}") from exc

    return full_path


def _process_image(
    data: bytes,
    width: int | None,
    format_pref: Literal["avif", "webp", "original"],
    max_pixels: int | None = None,
) -> tuple[bytes, str]:
    """Synchronous image processing block for thread executor."""

    resolved_max_pixels = max_pixels or _configured_image_max_pixels()
    try:
        with Image.open(BytesIO(data)) as img:
            validate_image_dimensions(*img.size, max_pixels=resolved_max_pixels)
            # Preserve aspect ratio
            w, h = img.size
            original_format = img.format or "JPEG"
            output_img: Image.Image = img

            if width and width < w:
                new_h = max(1, int(h * (width / w)))
                # LOW-W19: img.resize() returns a new Image object.  Keep the
                # source image bound to the context manager and close it before
                # switching the output reference so the resized object is not
                # accidentally closed by the source context manager.
                _resized = img.resize(
                    (width, new_h), resample=_resolve_resample_filter()
                )
                img.close()
                output_img = _resized

            buffer = BytesIO()
            if format_pref == "avif":
                try:
                    # Speed 8 encodes 768 px about 3x faster than the default
                    # (6) for about 5% more bytes, on a 0.5-CPU backend.
                    output_img.save(
                        buffer, format="AVIF", quality=60, speed=8, max_threads=1
                    )
                    return buffer.getvalue(), "image/avif"
                except (OSError, ValueError):
                    # RZ-20-04: Narrowed — AVIF plugin missing or encoding error.
                    logger.warning("AVIF encoding failed, falling back to WebP")
                    format_pref = "webp"

            if format_pref == "webp":
                output_img.save(buffer, format="WEBP", quality=80, method=6)
                return buffer.getvalue(), "image/webp"

            # If original or fallback
            output_img.save(buffer, format=original_format)
            return buffer.getvalue(), f"image/{str(original_format).lower()}"
    except Image.DecompressionBombError as exc:
        raise ImagePixelLimitError.from_decompression_bomb(resolved_max_pixels) from exc


def _guess_mime(path: str) -> str:
    import mimetypes

    mime, _ = mimetypes.guess_type(path)
    return mime or "application/octet-stream"
