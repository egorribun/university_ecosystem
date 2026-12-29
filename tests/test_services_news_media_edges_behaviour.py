from __future__ import annotations

import re
from pathlib import Path

import pytest

import app.services.news_media as news_media
from app.services.news_media import canonical_news_image_key, canonical_upload_key
from app.services.storage import S3Storage, StaticFSStorage


def _news_key(fill: str, extension: str = "jpg") -> str:
    return f"news_images/news_{fill * 32}.{extension}"


@pytest.mark.parametrize(
    "raw_url",
    [
        None,
        "",
        0,
        123,
        True,
        b"/static/news_images/file.jpg",
        ["/static/news_images/file.jpg"],
    ],
)
def test_rejects_empty_and_non_string_inputs(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, raw_url: object
) -> None:
    backend = StaticFSStorage(base_dir=tmp_path, base_url="/static")
    monkeypatch.setattr(news_media, "_get_storage_backend", lambda: backend)

    assert canonical_news_image_key(raw_url) is None
    assert canonical_upload_key(raw_url, re.compile(r".+")) is None


def test_rejects_unknown_storage_backend(monkeypatch: pytest.MonkeyPatch) -> None:
    class OtherStorage:
        base_url = "/static"

    monkeypatch.setattr(news_media, "_get_storage_backend", OtherStorage)
    url = f"/static/{_news_key('a')}"

    assert canonical_news_image_key(url) is None
    assert canonical_upload_key(url, re.compile(r".+")) is None


@pytest.mark.parametrize("extension", ["jpg", "png", "webp"])
def test_static_accepts_canonical_news_image_extensions(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, extension: str
) -> None:
    backend = StaticFSStorage(base_dir=tmp_path, base_url="/static")
    monkeypatch.setattr(news_media, "_get_storage_backend", lambda: backend)
    key = _news_key("a", extension)

    assert canonical_news_image_key(f"/static/{key}") == key


@pytest.mark.parametrize("configured_base", ["", "/"])
def test_static_supports_empty_and_slash_only_base_url(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, configured_base: str
) -> None:
    backend = StaticFSStorage(base_dir=tmp_path, base_url=configured_base)
    monkeypatch.setattr(news_media, "_get_storage_backend", lambda: backend)
    key = _news_key("b", "png")

    assert backend.base_url == ""
    assert canonical_news_image_key(f"/{key}") == key
    assert canonical_news_image_key(key) is None
    assert canonical_news_image_key(f"//{key}") is None
    assert canonical_news_image_key(f"/static/{key}") is None


def test_static_supports_absolute_and_prefixed_base_urls(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    absolute_backend = StaticFSStorage(
        base_dir=tmp_path, base_url="https://files.example/media"
    )
    monkeypatch.setattr(news_media, "_get_storage_backend", lambda: absolute_backend)
    abs_key = _news_key("c", "webp")

    assert canonical_news_image_key(f"https://files.example/media/{abs_key}") == abs_key
    assert canonical_news_image_key(f"/media/{abs_key}") is None
    assert canonical_news_image_key(f"https://files.example/media//{abs_key}") is None
    assert canonical_news_image_key(f"http://files.example/media/{abs_key}") is None

    prefixed_backend = StaticFSStorage(base_dir=tmp_path, base_url="/staticX")
    monkeypatch.setattr(news_media, "_get_storage_backend", lambda: prefixed_backend)
    prefix_key = _news_key("d", "jpg")

    assert canonical_news_image_key(f"/staticX/{prefix_key}") == prefix_key
    assert canonical_news_image_key(f"/static/{prefix_key}") is None
    assert canonical_news_image_key(f"/staticXY/{prefix_key}") is None


def test_static_preserves_trailing_space_in_base_url(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    backend = StaticFSStorage(base_dir=tmp_path, base_url="/static ")
    monkeypatch.setattr(news_media, "_get_storage_backend", lambda: backend)
    key = _news_key("a", "jpg")

    assert canonical_news_image_key(f"/static /{key}") == key
    assert canonical_news_image_key(f"/static/{key}") is None


def test_static_strips_trailing_slash_from_base_url(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    backend = StaticFSStorage(base_dir=tmp_path, base_url="/static")
    backend.base_url = "/static/"
    monkeypatch.setattr(news_media, "_get_storage_backend", lambda: backend)
    key = _news_key("b", "jpg")

    assert canonical_news_image_key(f"/static//{key}") is None
    assert canonical_news_image_key(f"/static/{key}") is None


def test_static_rejects_aliases_traversal_and_non_canonical_urls(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    backend = StaticFSStorage(base_dir=tmp_path, base_url="/static")
    monkeypatch.setattr(news_media, "_get_storage_backend", lambda: backend)
    key = _news_key("e", "jpg")

    for bad_url in (
        "   ",
        "/static",
        "/static/",
        key,
        f"static/{key}",
        f" /static/{key}",
        f"/static/{key} ",
        f"/static//{key}",
        f"//static/{key}",
        f"http://localhost:8000/static/{key}",
        f"https://foreign.example/static/{key}",
        f"/static/{key}?v=1",
        f"/static/{key}#top",
        f"/static/../{key}",
        f"/static/./{key}",
    ):
        assert canonical_news_image_key(bad_url) is None


@pytest.mark.parametrize(
    "candidate_key",
    [
        f"news_images/news_{'A' * 32}.jpg",
        f"news_images/news_{'a' * 31}.jpg",
        f"news_images/news_{'a' * 33}.jpg",
        f"news_images/news_{'a' * 32}.gif",
        f"news_images/news_{'a' * 32}.jpeg",
        f"news_images/news_{'a' * 32}.JPG",
        f"news_images/news_{'a' * 31}\u0430.jpg",
        f"other_dir/news_{'a' * 32}.jpg",
        f"news_images/news_{'a' * 32}.jpg/extra",
        f"prefix/news_images/news_{'a' * 32}.jpg",
        f"news_images/news_{'a' * 32}.jpg\n",
    ],
)
def test_news_image_pattern_rejects_invalid_keys(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, candidate_key: str
) -> None:
    backend = StaticFSStorage(base_dir=tmp_path, base_url="/static")
    monkeypatch.setattr(news_media, "_get_storage_backend", lambda: backend)

    assert canonical_news_image_key(f"/static/{candidate_key}") is None


@pytest.mark.parametrize("extension", ["jpg", "png", "webp"])
def test_s3_accepts_canonical_news_image_extensions(
    monkeypatch: pytest.MonkeyPatch, extension: str
) -> None:
    backend = S3Storage(bucket="news-media-bucket", base_url="https://cdn.example")
    monkeypatch.setattr(news_media, "_get_storage_backend", lambda: backend)
    key = _news_key("c", extension)

    assert canonical_news_image_key(f"https://cdn.example/{key}") == key


def test_s3_supports_empty_base_url_and_endpoint_derived_base_url(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    default_backend = S3Storage(bucket="news-media-bucket", base_url="")
    monkeypatch.setattr(news_media, "_get_storage_backend", lambda: default_backend)
    default_key = _news_key("d", "png")

    assert default_backend.base_url == "https://news-media-bucket.s3.amazonaws.com"
    assert (
        canonical_news_image_key(
            f"https://news-media-bucket.s3.amazonaws.com/{default_key}"
        )
        == default_key
    )
    assert canonical_news_image_key(f"/{default_key}") is None
    assert canonical_news_image_key(f"s3://news-media-bucket/{default_key}") is None

    endpoint_backend = S3Storage(
        bucket="news-media-bucket",
        base_url=None,
        endpoint_url="https://minio.example/",
    )
    monkeypatch.setattr(news_media, "_get_storage_backend", lambda: endpoint_backend)
    endpoint_key = _news_key("e", "webp")

    assert endpoint_backend.base_url == "https://minio.example/news-media-bucket"
    assert (
        canonical_news_image_key(
            f"https://minio.example/news-media-bucket/{endpoint_key}"
        )
        == endpoint_key
    )
    assert (
        canonical_news_image_key(f"https://minio.example/other-bucket/{endpoint_key}")
        is None
    )


def test_s3_supports_path_prefixed_and_relative_base_urls(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    prefixed_backend = S3Storage(
        bucket="news-media-bucket", base_url="https://cdn.example/uploads"
    )
    monkeypatch.setattr(news_media, "_get_storage_backend", lambda: prefixed_backend)
    prefix_key = _news_key("f", "jpg")

    assert (
        canonical_news_image_key(f"https://cdn.example/uploads/{prefix_key}")
        == prefix_key
    )
    assert (
        canonical_news_image_key(f"https://cdn.example/uploadsX/{prefix_key}") is None
    )
    assert canonical_news_image_key(f"https://cdn.example/{prefix_key}") is None

    relative_backend = S3Storage(bucket="news-media-bucket", base_url="/cdnX")
    monkeypatch.setattr(news_media, "_get_storage_backend", lambda: relative_backend)
    rel_key = _news_key("a", "webp")

    assert canonical_news_image_key(f"/cdnX/{rel_key}") == rel_key
    assert canonical_news_image_key(f"/cdn/{rel_key}") is None
    assert canonical_news_image_key(f"/cdnX//{rel_key}") is None
    assert canonical_news_image_key(rel_key) is None


@pytest.mark.parametrize(
    "configured_base",
    ["https://cdn.example", "https://cdn.example/uploads"],
)
def test_s3_strips_trailing_slash_from_base_url(
    monkeypatch: pytest.MonkeyPatch, configured_base: str
) -> None:
    backend = S3Storage(bucket="news-media-bucket", base_url=configured_base)
    backend.base_url = f"{configured_base}/"
    monkeypatch.setattr(news_media, "_get_storage_backend", lambda: backend)
    key = _news_key("b", "jpg")

    assert canonical_news_image_key(f"{configured_base}/{key}") == key
    assert canonical_news_image_key(f"{configured_base}//{key}") is None


def test_s3_rejects_aliases_and_non_canonical_urls(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    backend = S3Storage(bucket="news-media-bucket", base_url="https://cdn.example")
    monkeypatch.setattr(news_media, "_get_storage_backend", lambda: backend)
    key = _news_key("f", "png")

    for bad_url in (
        "   ",
        "https://cdn.example",
        "https://cdn.example/",
        key,
        f"s3://news-media-bucket/{key}",
        f"http://cdn.example/{key}",
        f"https://other.example/{key}",
        f"https://cdn.example//{key}",
        f"https://cdn.example/{key}?v=1",
        f"https://cdn.example/{key}#part",
        f"https://cdn.example/{key};p=1",
        f" https://cdn.example/{key}",
        f"https://cdn.example/{key} ",
        f"https://cdn.example/{key}\n",
        f"https://cdn.example/news_images/../{key}",
        "https://cdn.example/news_images/not-valid.png",
    ):
        assert canonical_news_image_key(bad_url) is None


def test_canonical_upload_key_applies_custom_pattern_with_fullmatch(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    pattern = re.compile(r"avatars/user_[0-9]+\.png", flags=re.ASCII)
    static_backend = StaticFSStorage(base_dir=tmp_path, base_url="/static")
    monkeypatch.setattr(news_media, "_get_storage_backend", lambda: static_backend)

    assert (
        canonical_upload_key("/static/avatars/user_42.png", pattern)
        == "avatars/user_42.png"
    )
    assert canonical_upload_key("/static/avatars/user_42.png.extra", pattern) is None
    assert canonical_upload_key("/static/prefix/avatars/user_42.png", pattern) is None
    assert canonical_upload_key("/static/avatars/user_\u0664.png", pattern) is None
    assert canonical_upload_key(f"/static/{_news_key('a', 'png')}", pattern) is None

    s3_backend = S3Storage(bucket="news-media-bucket", base_url="https://cdn.example")
    monkeypatch.setattr(news_media, "_get_storage_backend", lambda: s3_backend)

    assert (
        canonical_upload_key("https://cdn.example/avatars/user_42.png", pattern)
        == "avatars/user_42.png"
    )
    assert (
        canonical_upload_key("https://cdn.example/avatars/user_42.png.extra", pattern)
        is None
    )
    assert (
        canonical_upload_key("https://cdn.example/prefix/avatars/user_42.png", pattern)
        is None
    )
    assert (
        canonical_upload_key("https://cdn.example/avatars/user_\u0664.png", pattern)
        is None
    )
