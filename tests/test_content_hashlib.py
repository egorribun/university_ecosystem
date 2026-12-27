"""The secrets policy chain hashes each content once and never a stale one."""

from __future__ import annotations

import hashlib
from pathlib import Path

from tests import test_verify_secrets_baseline as policy_tests
from tests.helpers import content_hashlib

ROOT = Path(__file__).resolve().parents[1]
POLICY = "quality/security-false-positive-dispositions.json"


def _content(tail: bytes) -> bytes:
    return b"a" * content_hashlib.MINIMUM_CACHED_BYTES + tail


def test_equal_content_is_hashed_once_and_changed_content_anew() -> None:
    content_hashlib._hashed.cache_clear()
    content = _content(b"1")
    equal = bytes(bytearray(content))
    changed = _content(b"2")
    # Same length, head and tail: a key made of a sample would not see it.
    middle = len(content) // 2
    swapped = content[:middle] + b"b" + content[middle + 1 :]
    assert equal == content and equal is not content
    assert len(swapped) == len(content) and swapped != content

    for data in (content, equal, changed, swapped, content):
        assert content_hashlib.sha256(data).digest() == hashlib.sha256(data).digest()

    info = content_hashlib._hashed.cache_info()
    assert (info.misses, info.hits) == (3, 2)


def test_sha1_and_sha512_are_the_real_algorithms() -> None:
    content = _content(b"other")

    for name in ("sha1", "sha512"):
        served = getattr(content_hashlib, name)(content, usedforsecurity=False)
        real = hashlib.new(name, content, usedforsecurity=False)
        assert (served.name, served.digest()) == (real.name, real.digest())


def test_a_returned_hasher_can_be_updated_without_changing_the_kept_one() -> None:
    content = _content(b"update")
    hasher = content_hashlib.sha256(content)
    hasher.update(b"more")

    assert hasher.digest() == hashlib.sha256(content + b"more").digest()
    assert content_hashlib.sha256(content).hexdigest() == (
        hashlib.sha256(content).hexdigest()
    )


def test_mutable_and_short_inputs_are_read_on_every_call() -> None:
    content_hashlib._hashed.cache_clear()
    mutable = bytearray(_content(b"mutable"))
    for data in (mutable, memoryview(mutable), b"short", b""):
        assert content_hashlib.sha256(data).digest() == hashlib.sha256(data).digest()
    mutable[0] = 0
    assert content_hashlib.sha256(mutable).digest() == hashlib.sha256(mutable).digest()
    assert content_hashlib.sha256().digest() == hashlib.sha256().digest()

    assert content_hashlib._hashed.cache_info().currsize == 0


def test_the_policy_chain_hashes_each_content_once() -> None:
    # Fails when the policy tests go back to the plain hashlib: nothing is kept
    # and every walk over the restore layers hashes the same bytes again.
    live = (ROOT / POLICY).read_bytes()
    content_hashlib._hashed.cache_clear()
    restored = policy_tests._cleanup1212_source_if_current(POLICY, live)
    first = content_hashlib._hashed.cache_info()
    assert restored != live
    assert first.misses > 0

    assert policy_tests._cleanup1212_source_if_current(POLICY, live) == restored
    second = content_hashlib._hashed.cache_info()
    assert second.misses == first.misses
    assert second.hits > first.hits

    # One changed byte is another content: the chain sees it, not a kept digest.
    changed = live + b"\n"
    assert policy_tests._cleanup1212_source_if_current(POLICY, changed) == changed
    assert content_hashlib._hashed.cache_info().misses == second.misses + 1
