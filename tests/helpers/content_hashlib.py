"""``hashlib`` for the secrets policy chain: each content is hashed once.

Every restore layer asks for the digest of the bytes the newer layers hand it,
and walks the newer layers again from inside its own restore. So one content was
hashed thousands of times in a test run, and the run time grew with the square
of the number of layers.

A digest depends on the content alone, so it is kept by content and by nothing
else: bytes that differ in one byte get their own digest. Nothing that a test
can edit (pins, hunks, reversals, records) is cached here.
"""

from __future__ import annotations

import functools
import hashlib
from collections.abc import Buffer
from hashlib import sha1, sha512

__all__ = ["sha1", "sha256", "sha512"]

# Shorter inputs are about as cheap to hash as to look up.
MINIMUM_CACHED_BYTES = 4096


# One worker sees about 1,300 distinct contents of this size in a full run.
@functools.lru_cache(maxsize=2048)
def _hashed(content: bytes) -> hashlib._Hash:
    return hashlib.sha256(content)


def sha256(data: Buffer = b"", *, usedforsecurity: bool = True) -> hashlib._Hash:
    """Return ``hashlib.sha256(data)``; long ``bytes`` are hashed only once."""

    if (
        usedforsecurity
        and isinstance(data, bytes)
        and len(data) >= MINIMUM_CACHED_BYTES
    ):
        # A copy: a caller that updates its hasher must not change the kept one.
        return _hashed(data).copy()
    return hashlib.sha256(data, usedforsecurity=usedforsecurity)
