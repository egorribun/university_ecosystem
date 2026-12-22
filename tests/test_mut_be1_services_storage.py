"""Behaviour tests for surviving mutants in ``app.services.storage``."""

from __future__ import annotations

import asyncio

import pytest

from app.services import storage


@pytest.mark.asyncio
async def test_probe_bucket_is_bounded_by_the_read_timeout(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(storage, "_S3_READ_TIMEOUT", 0)

    class _YieldingS3Client:
        async def head_bucket(self, *, Bucket: str) -> None:
            assert Bucket == "uploads"
            # One yield: an expired deadline cancels the call here.
            await asyncio.sleep(0)

    backend = storage.S3Storage(bucket="uploads", client=_YieldingS3Client())

    with pytest.raises(TimeoutError):
        await backend.probe_bucket()
