"""Backends list the direct children of one exact prefix, bounded by a limit."""

from __future__ import annotations

import os
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import pytest

from app.services.storage import S3Storage, StaticFSStorage, StoredObject

STAMP = datetime(2030, 1, 1, 12, 0, tzinfo=UTC)


class _FakeS3:
    def __init__(self, pages: list[dict[str, Any]]) -> None:
        self.pages = pages
        self.calls: list[dict[str, Any]] = []

    async def list_objects_v2(self, **kwargs: Any) -> dict[str, Any]:
        self.calls.append(kwargs)
        return self.pages[len(self.calls) - 1]


def _storage(client: _FakeS3) -> S3Storage:
    return S3Storage(bucket="uploads", client=client)


@pytest.mark.asyncio
async def test_s3_lists_direct_children_across_continuation_pages() -> None:
    client = _FakeS3(
        [
            {
                "IsTruncated": True,
                "NextContinuationToken": "page-2",
                "Contents": [
                    {"Key": "tmp/event_images/", "LastModified": STAMP},
                    {"Key": "tmp/event_images/a.jpg", "LastModified": STAMP},
                    {"Key": "tmp/event_images/nested/b.jpg", "LastModified": STAMP},
                ],
            },
            {
                "IsTruncated": False,
                "Contents": [
                    {
                        "Key": "tmp/event_images/c.png",
                        "LastModified": STAMP.replace(tzinfo=None),
                    },
                    {"Key": "tmp/event_images_other/d.png", "LastModified": STAMP},
                ],
            },
        ]
    )

    listed = await _storage(client).list_objects("tmp/event_images/", limit=10)

    assert listed == [
        StoredObject("tmp/event_images/a.jpg", STAMP),
        StoredObject("tmp/event_images/c.png", STAMP),
    ]
    assert client.calls == [
        {"Bucket": "uploads", "Prefix": "tmp/event_images/", "MaxKeys": 10},
        {
            "Bucket": "uploads",
            "Prefix": "tmp/event_images/",
            "MaxKeys": 10,
            "ContinuationToken": "page-2",
        },
    ]


@pytest.mark.asyncio
async def test_s3_stops_at_the_limit() -> None:
    client = _FakeS3(
        [
            {
                "IsTruncated": True,
                "NextContinuationToken": "more",
                "Contents": [
                    {"Key": f"tmp/event_images/{index}.jpg", "LastModified": STAMP}
                    for index in range(3)
                ],
            }
        ]
    )

    listed = await _storage(client).list_objects("tmp/event_images/", limit=2)

    assert [item.key for item in listed] == [
        "tmp/event_images/0.jpg",
        "tmp/event_images/1.jpg",
    ]
    assert len(client.calls) == 1
    assert client.calls[0]["MaxKeys"] == 2


@pytest.mark.asyncio
async def test_s3_stops_when_a_truncated_page_has_no_token() -> None:
    client = _FakeS3([{"IsTruncated": True, "Contents": []}])

    assert await _storage(client).list_objects("tmp/event_images/", limit=5) == []
    assert len(client.calls) == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("prefix", ["", "tmp/event_images", "../tmp/", "a//b/"])
async def test_s3_rejects_an_unsafe_prefix(prefix: str) -> None:
    with pytest.raises(ValueError, match="prefix"):
        await _storage(_FakeS3([])).list_objects(prefix, limit=1)


@pytest.mark.asyncio
async def test_filesystem_lists_regular_files_directly_under_the_prefix(
    tmp_path: Path,
) -> None:
    directory = tmp_path / "tmp" / "event_images"
    (directory / "nested").mkdir(parents=True)
    (directory / "a.jpg").write_bytes(b"a")
    (directory / "b.png").write_bytes(b"b")
    (directory / "nested" / "c.jpg").write_bytes(b"c")
    os.utime(directory / "a.jpg", (STAMP.timestamp(), STAMP.timestamp()))
    storage = StaticFSStorage(tmp_path)

    listed = await storage.list_objects("tmp/event_images/", limit=10)

    assert sorted(item.key for item in listed) == [
        "tmp/event_images/a.jpg",
        "tmp/event_images/b.png",
    ]
    by_key = {item.key: item.last_modified for item in listed}
    assert by_key["tmp/event_images/a.jpg"] == STAMP
    assert len(await storage.list_objects("tmp/event_images/", limit=1)) == 1


@pytest.mark.asyncio
async def test_filesystem_returns_nothing_for_a_missing_prefix(tmp_path: Path) -> None:
    assert (
        await StaticFSStorage(tmp_path).list_objects("tmp/event_images/", limit=5) == []
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("prefix", ["", "tmp/event_images", "../tmp/", "a//b/"])
async def test_filesystem_rejects_an_unsafe_prefix(tmp_path: Path, prefix: str) -> None:
    with pytest.raises(ValueError, match="prefix"):
        await StaticFSStorage(tmp_path).list_objects(prefix, limit=1)
