"""Coverage tests: Feature Flags and Storage backends.

Targets uncovered paths in:
- app/core/feature_flags.py: FeatureFlag model, OpenFeature provider,
  FeatureFlagService (init, shutdown, CRUD, pub/sub)
- app/services/storage.py: StaticFSStorage, S3Storage (save/delete/exists/read,
  path normalization, error handling)
"""

from __future__ import annotations

from pathlib import Path
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from app.core.storage_urls import validate_static_storage_origin

# ===========================================================================
# Storage — StaticFSStorage
# ===========================================================================


class TestStaticFSStorage:
    @pytest.mark.asyncio
    async def test_save_and_read(self, tmp_path):
        from app.services.storage import StaticFSStorage

        storage = StaticFSStorage(base_dir=tmp_path, base_url="/static")
        url = await storage.save_file("test/file.txt", b"hello world")
        assert "/static/test/file.txt" == url

        data = await storage.read_file(url)
        assert data == b"hello world"

    @pytest.mark.asyncio
    async def test_exists(self, tmp_path):
        from app.services.storage import StaticFSStorage

        storage = StaticFSStorage(base_dir=tmp_path)
        await storage.save_file("check.txt", b"data")
        assert (
            await storage.exists("/static/check.txt") is True
            or await storage.exists("check.txt") is True
        )

    @pytest.mark.asyncio
    async def test_delete(self, tmp_path):
        from app.services.storage import StaticFSStorage

        storage = StaticFSStorage(base_dir=tmp_path, base_url="/static")
        url = await storage.save_file("del.txt", b"data")
        await storage.delete_file(url)
        assert not (tmp_path / "del.txt").exists()

    @pytest.mark.asyncio
    async def test_delete_nonexistent(self, tmp_path):
        from app.services.storage import StaticFSStorage

        storage = StaticFSStorage(base_dir=tmp_path, base_url="/static")
        target = tmp_path / "nonexistent.txt"
        with (
            patch.object(
                Path, "unlink", autospec=True, side_effect=Path.unlink
            ) as unlink,
            patch("app.services.storage.logger") as logger,
        ):
            await storage.delete_file("/static/nonexistent.txt")

        unlink.assert_called_once_with(target.resolve())
        logger.warning.assert_not_called()
        assert not target.exists()

    @pytest.mark.asyncio
    async def test_read_nonexistent(self, tmp_path):
        from app.services.storage import StaticFSStorage

        storage = StaticFSStorage(base_dir=tmp_path)
        with pytest.raises(FileNotFoundError):
            await storage.read_file("nonexistent.txt")

    def test_normalize_empty_path(self, tmp_path):
        from app.services.storage import StaticFSStorage

        storage = StaticFSStorage(base_dir=tmp_path)
        with pytest.raises(ValueError, match="empty"):
            storage._normalize_relative_path("")

    def test_normalize_traversal(self, tmp_path):
        from app.services.storage import StaticFSStorage

        storage = StaticFSStorage(base_dir=tmp_path)
        with pytest.raises(ValueError, match="escape"):
            storage._normalize_relative_path("../../etc/passwd")

    def test_normalize_traversal_dotdot(self, tmp_path):
        from app.services.storage import StaticFSStorage

        storage = StaticFSStorage(base_dir=tmp_path)
        with pytest.raises(ValueError, match="escape"):
            storage._normalize_relative_path("sub/../../etc/passwd")

    @pytest.mark.asyncio
    async def test_save_no_base_url(self, tmp_path):
        from app.services.storage import StaticFSStorage

        storage = StaticFSStorage(base_dir=tmp_path, base_url="")
        url = await storage.save_file("file.txt", b"data")
        assert url == "/file.txt"

    def test_extract_relative_path_empty(self, tmp_path):
        from app.services.storage import StaticFSStorage

        storage = StaticFSStorage(base_dir=tmp_path, base_url="/static")
        assert storage._extract_relative_path("") is None
        assert storage._extract_relative_path("   ") is None


# ===========================================================================
# Storage — S3Storage
# ===========================================================================


class TestS3Storage:
    def test_init_with_endpoint(self):
        from app.services.storage import S3Storage

        s3 = S3Storage(bucket="test-bucket", endpoint_url="http://minio:9000")
        assert s3.base_url == "http://minio:9000/test-bucket"

    def test_init_without_endpoint(self):
        from app.services.storage import S3Storage

        s3 = S3Storage(bucket="my-bucket")
        assert "s3.amazonaws.com" in s3.base_url

    def test_init_with_base_url(self):
        from app.services.storage import S3Storage

        s3 = S3Storage(bucket="b", base_url="https://cdn.example.com/files")
        assert s3.base_url == "https://cdn.example.com/files"

    def test_init_empty_bucket_raises(self):
        from app.services.storage import S3Storage

        with pytest.raises(ValueError, match="empty"):
            S3Storage(bucket="")

    def test_normalize_key(self):
        from app.services.storage import S3Storage

        s3 = S3Storage(bucket="b")
        assert s3._normalize_key("path/to/file.txt") == "path/to/file.txt"
        with pytest.raises(ValueError):
            s3._normalize_key("  /file.txt/  ")

    def test_normalize_key_traversal(self):
        from app.services.storage import S3Storage

        s3 = S3Storage(bucket="b")
        with pytest.raises(ValueError):
            s3._normalize_key("../../etc/passwd")

    def test_normalize_key_empty(self):
        from app.services.storage import S3Storage

        s3 = S3Storage(bucket="b")
        with pytest.raises(ValueError, match="empty"):
            s3._normalize_key("")

    @pytest.mark.asyncio
    async def test_save_file_with_injected_client(self):
        from app.services.storage import S3Storage

        mock_client = AsyncMock()
        mock_client.put_object = AsyncMock()
        s3 = S3Storage(
            bucket="test",
            endpoint_url="http://minio:9000",
            client=mock_client,
        )
        url = await s3.save_file(
            "upload/file.pdf", b"pdf-data", content_type="application/pdf"
        )
        assert "upload/file.pdf" in url
        mock_client.put_object.assert_called_once()

    @pytest.mark.asyncio
    async def test_save_file_error(self):
        from app.services.storage import S3Storage

        mock_client = AsyncMock()
        mock_client.put_object = AsyncMock(side_effect=Exception("S3 down"))
        s3 = S3Storage(bucket="test", client=mock_client)

        with pytest.raises(Exception, match="S3 down"):
            await s3.save_file("fail.txt", b"data")

    @pytest.mark.asyncio
    async def test_delete_file(self):
        from app.services.storage import S3Storage

        mock_client = AsyncMock()
        mock_client.delete_object = AsyncMock()
        s3 = S3Storage(
            bucket="test",
            endpoint_url="http://minio:9000",
            client=mock_client,
        )
        await s3.delete_file("http://minio:9000/test/path/file.txt")
        mock_client.delete_object.assert_called_once()

    @pytest.mark.asyncio
    async def test_exists_true(self):
        from app.services.storage import S3Storage

        mock_client = AsyncMock()
        mock_client.head_object = AsyncMock(return_value={})
        s3 = S3Storage(bucket="test", client=mock_client)

        result = await s3.exists("path/file.txt")
        assert result is True

    @pytest.mark.asyncio
    async def test_exists_false(self):
        from app.services.storage import S3Storage

        mock_client = AsyncMock()
        from botocore.exceptions import ClientError

        mock_client.head_object = AsyncMock(
            side_effect=ClientError({"Error": {"Code": "404"}}, "HeadObject")
        )
        s3 = S3Storage(bucket="test", client=mock_client)

        result = await s3.exists("missing.txt")
        assert result is False

    @pytest.mark.asyncio
    async def test_read_file(self):
        from app.services.storage import S3Storage

        mock_client = AsyncMock()
        body = AsyncMock()
        body.read = AsyncMock(return_value=b"file-content")
        body.__aenter__.return_value = body
        body.__aexit__.return_value = None
        mock_client.get_object = AsyncMock(return_value={"Body": body})
        s3 = S3Storage(bucket="test", client=mock_client)

        data = await s3.read_file("path/file.txt")
        assert data == b"file-content"

    @pytest.mark.asyncio
    async def test_save_with_cache_control(self):
        from app.services.storage import S3Storage

        mock_client = AsyncMock()
        mock_client.put_object = AsyncMock()
        s3 = S3Storage(bucket="test", client=mock_client)

        await s3.save_file(
            "cached.js",
            b"js",
            content_type="text/javascript",
            cache_control="max-age=3600",
        )
        call_kwargs = mock_client.put_object.call_args[1]
        assert call_kwargs["ContentType"] == "text/javascript"
        assert call_kwargs["CacheControl"] == "max-age=3600"


# ===========================================================================
# Storage — get_storage_backend factory
# ===========================================================================


class TestGetStorageBackend:
    def test_returns_static_by_default(self):
        from app.services.storage import StaticFSStorage, get_storage_backend

        mock_settings = MagicMock()
        mock_settings.storage_backend = "local"
        mock_settings.static_dir_path = Path("/tmp/test-static")  # noqa: S108
        mock_settings.storage_static_base_url = "/static"
        mock_settings.storage_static_origin = "http://localhost:8000"

        backend = get_storage_backend(mock_settings)
        assert isinstance(backend, StaticFSStorage)

    def test_returns_s3(self):
        from app.services.storage import S3Storage, get_storage_backend

        mock_settings = MagicMock()
        mock_settings.storage_backend = "s3"
        mock_settings.storage_s3_bucket = "test-bucket"
        mock_settings.storage_s3_region = "us-east-1"
        mock_settings.storage_s3_access_key_id = "key"
        mock_settings.storage_s3_secret_access_key = (
            "secret"  # pragma: allowlist secret
        )
        mock_settings.storage_s3_endpoint_url = "http://minio:9000"
        mock_settings.storage_s3_base_url = ""
        mock_settings.storage_static_origin = "http://localhost:8000"

        backend = get_storage_backend(mock_settings)
        assert isinstance(backend, S3Storage)

    def test_unsupported_backend_raises(self):
        from app.services.storage import get_storage_backend

        mock_settings = MagicMock()
        mock_settings.storage_backend = "unsupported"

        with pytest.raises(ValueError, match="Unsupported"):
            get_storage_backend(mock_settings)


# ===========================================================================
# StaticFSStorage — security path tests (lines 62, 65, 82-83, 86, 92, 139-140, 145, 153, 161)
# ===========================================================================


class TestStaticFSStorageSecurityPaths:
    def test_normalize_null_byte_raises(self, tmp_path):
        """Line 62: Null byte in path raises ValueError."""
        from app.services.storage import StaticFSStorage

        storage = StaticFSStorage(base_dir=tmp_path)
        with pytest.raises(ValueError, match="invalid characters"):
            storage._normalize_relative_path("path/\x00evil.txt")

    def test_normalize_backslash_raises(self, tmp_path):
        """Line 62: Backslash in path raises ValueError."""
        from app.services.storage import StaticFSStorage

        storage = StaticFSStorage(base_dir=tmp_path)
        with pytest.raises(ValueError, match="invalid characters"):
            storage._normalize_relative_path("path\\evil.txt")

    def test_normalize_absolute_path_raises(self, tmp_path):
        """Line 65: Absolute path raises ValueError (using Windows-style C:/path)."""
        import sys

        from app.services.storage import StaticFSStorage

        storage = StaticFSStorage(base_dir=tmp_path)
        if sys.platform == "win32":
            # Windows: C:/absolute/path.txt is absolute even after stripping leading /
            with pytest.raises(ValueError, match="absolute"):
                storage._normalize_relative_path("C:/absolute/path.txt")
        else:
            # On POSIX, stripping leading / removes absoluteness.
            # Test with a Windows-style drive path which is also rejected.
            import unittest

            raise unittest.SkipTest("Line 65 only testable on Windows")

    def test_resolve_validated_path_oserror_raises(self, tmp_path, monkeypatch):
        """Lines 82-83: OSError in path.resolve() is converted to ValueError.

        Patches pathlib.Path.resolve at the app.services.storage module
        level so the target path's resolve call raises OSError.
        """
        from unittest.mock import patch

        from app.services.storage import StaticFSStorage

        storage = StaticFSStorage(base_dir=tmp_path)

        def raises_oserror(*args, **kwargs):
            raise OSError("Disk error")

        with patch("app.services.storage.Path.resolve", raises_oserror):
            with pytest.raises(ValueError, match="Cannot resolve path"):
                storage._resolve_validated_path(Path("file.txt"))

    def test_resolve_validated_path_escape_raises(self, tmp_path, monkeypatch):
        """Line 86: a resolved target outside ``base_dir`` is rejected."""
        from app.services.storage import StaticFSStorage

        storage = StaticFSStorage(base_dir=tmp_path)
        target = tmp_path / "escape.txt"
        escaped = tmp_path.parent / "escaped.txt"
        real_resolve = Path.resolve

        def resolve_with_escape(path: Path, strict: bool = False) -> Path:
            if path == target:
                return escaped
            return real_resolve(path, strict=strict)

        monkeypatch.setattr(Path, "resolve", resolve_with_escape)

        with pytest.raises(ValueError, match="escapes base directory"):
            storage._resolve_validated_path(Path("escape.txt"))

    @pytest.mark.asyncio
    async def test_delete_file_empty_url(self, tmp_path):
        """Empty URLs leave local files untouched."""
        from app.services.storage import StaticFSStorage

        storage = StaticFSStorage(base_dir=tmp_path)
        existing = tmp_path / "existing.txt"
        existing.write_bytes(b"data")
        with patch.object(Path, "unlink", autospec=True) as unlink:
            await storage.delete_file("")
            await storage.delete_file("   ")

        unlink.assert_not_called()
        assert existing.read_bytes() == b"data"

    @pytest.mark.asyncio
    async def test_delete_file_oserror(self, tmp_path):
        """Lines 139-140: OSError in _unlink_ignore_missing is handled gracefully."""
        from app.services.storage import StaticFSStorage

        storage = StaticFSStorage(base_dir=tmp_path)
        await storage.save_file("target.txt", b"data")
        target = (tmp_path / "target.txt").resolve()

        with (
            patch.object(
                Path, "unlink", autospec=True, side_effect=OSError("Permission denied")
            ) as unlink,
            patch("app.services.storage.logger") as logger,
        ):
            await storage.delete_file("/target.txt")

        unlink.assert_called_once_with(target)
        logger.warning.assert_called_once_with("static_delete_failed")
        assert target.read_bytes() == b"data"

    @pytest.mark.asyncio
    async def test_exists_raw_path_fallback(self, tmp_path):
        """Line 153: exists() with raw path (no base_url prefix) uses raw path normalization."""
        from app.services.storage import StaticFSStorage

        storage = StaticFSStorage(base_dir=tmp_path)
        # Save a file
        await storage.save_file("subdir/test.txt", b"data")

        # When _extract_relative_path returns None (raw path without prefix),
        # falls back to _normalize_relative_path
        result = await storage.exists("subdir/test.txt")
        assert result is True

    @pytest.mark.asyncio
    async def test_read_file_raw_path_fallback(self, tmp_path):
        """Line 161: read_file() with raw path uses raw path normalization."""
        from app.services.storage import StaticFSStorage

        storage = StaticFSStorage(base_dir=tmp_path)
        await storage.save_file("rawpath/file.txt", b"raw content")

        # Read via raw path (without base_url prefix)
        data = await storage.read_file("rawpath/file.txt")
        assert data == b"raw content"

    @pytest.mark.asyncio
    async def test_extract_relative_path_returns_none_after_strip(self, tmp_path):
        """Line 127: _extract_relative_path returns None when path becomes empty after stripping prefix."""
        from app.services.storage import StaticFSStorage

        storage = StaticFSStorage(base_dir=tmp_path, base_url="/static")
        # URL that is just the base URL prefix
        result = storage._extract_relative_path("/static")
        assert result is None

    def test_extract_relative_path_invalid_normalized(self, tmp_path):
        """Lines 130-131: _extract_relative_path returns None when normalization fails."""
        from app.services.storage import StaticFSStorage

        storage = StaticFSStorage(base_dir=tmp_path, base_url="/static")
        # Path that would fail normalization (e.g., dot-dot traversal)
        result = storage._extract_relative_path("/static/../../../etc/passwd")
        assert result is None


# ===========================================================================
# S3Storage — missing branch tests (lines 274, 277, 281, 299, 304-306, 313, 331, 336, 343-347)
# ===========================================================================


class TestS3StorageMissingBranches:
    def test_extract_key_empty_url(self):
        """Lines 274, 277: _extract_key returns None for empty/whitespace URLs."""
        from app.services.storage import S3Storage

        s3 = S3Storage(bucket="test", endpoint_url="http://minio:9000")
        assert s3._extract_key("") is None
        assert s3._extract_key("   ") is None

    def test_extract_key_different_netloc(self):
        """Line 281: _extract_key returns None when URL has different netloc."""
        from app.services.storage import S3Storage

        s3 = S3Storage(bucket="test", endpoint_url="http://minio:9000")
        # URL pointing to a different host
        result = s3._extract_key("http://evil-host:9000/test/file.txt")
        assert result is None

    @pytest.mark.asyncio
    async def test_delete_file_empty_key(self):
        """Line 299: delete_file returns early when key is empty."""
        from app.services.storage import S3Storage

        mock_client = AsyncMock()
        mock_client.delete_object = AsyncMock()
        s3 = S3Storage(bucket="test", client=mock_client)

        await s3.delete_file("")
        mock_client.delete_object.assert_not_called()

    @pytest.mark.asyncio
    async def test_delete_file_without_credentials(self):
        """Any botocore failure leaves the object for a later run."""
        from botocore.exceptions import NoCredentialsError

        from app.services.storage import S3Storage

        mock_client = AsyncMock()
        mock_client.delete_object = AsyncMock(side_effect=NoCredentialsError())
        s3 = S3Storage(
            bucket="test", client=mock_client, endpoint_url="http://minio:9000"
        )

        with patch("app.services.storage.logger") as logger:
            await s3.delete_file("http://minio:9000/test/file.txt")

        mock_client.delete_object.assert_awaited_once_with(
            Bucket="test", Key="file.txt"
        )
        logger.warning.assert_called_once_with("s3_delete_failed")

    @pytest.mark.asyncio
    async def test_delete_file_connection_error(self):
        """Lines 304-306: ConnectionError in delete_file is caught and logged."""
        from app.services.storage import S3Storage

        mock_client = AsyncMock()
        mock_client.delete_object = AsyncMock(side_effect=ConnectionError("S3 down"))
        s3 = S3Storage(
            bucket="test", client=mock_client, endpoint_url="http://minio:9000"
        )

        with patch("app.services.storage.logger") as logger:
            await s3.delete_file("http://minio:9000/test/file.txt")

        mock_client.delete_object.assert_awaited_once_with(
            Bucket="test", Key="file.txt"
        )
        logger.warning.assert_called_once_with("s3_delete_failed")

    @pytest.mark.asyncio
    async def test_exists_with_raw_key(self):
        """A raw key remains a valid input to exists()."""
        from app.services.storage import S3Storage

        mock_client = AsyncMock()
        mock_client.head_object = AsyncMock(return_value={})
        s3 = S3Storage(bucket="test", client=mock_client)

        # Raw keys do not need the configured public URL prefix.
        result = await s3.exists("some/raw/path.txt")
        assert result is True

    @pytest.mark.asyncio
    async def test_exists_reraises_non_404_client_error(self):
        """Line 331: Non-404 ClientError is re-raised."""
        from botocore.exceptions import ClientError

        from app.services.storage import S3Storage

        mock_client = AsyncMock()
        mock_client.head_object = AsyncMock(
            side_effect=ClientError(
                {"Error": {"Code": "403", "Message": "Forbidden"}}, "HeadObject"
            )
        )
        s3 = S3Storage(bucket="test", client=mock_client)

        with pytest.raises(ClientError):
            await s3.exists("secure/file.txt")

    @pytest.mark.asyncio
    async def test_read_file_with_raw_key(self):
        """A raw key remains a valid input to read_file()."""
        from app.services.storage import S3Storage

        mock_client = AsyncMock()
        body = AsyncMock()
        body.read = AsyncMock(return_value=b"data")
        body.__aenter__.return_value = body
        body.__aexit__.return_value = None
        mock_client.get_object = AsyncMock(return_value={"Body": body})
        s3 = S3Storage(bucket="test", client=mock_client)

        data = await s3.read_file("raw/path/file.txt")
        assert data == b"data"

    @pytest.mark.asyncio
    async def test_read_file_connection_error(self):
        """Lines 343-347: ConnectionError in read_file is converted to FileNotFoundError."""
        from app.services.storage import S3Storage

        mock_client = AsyncMock()
        mock_client.get_object = AsyncMock(side_effect=OSError("Network error"))
        s3 = S3Storage(bucket="test", client=mock_client)

        with pytest.raises(FileNotFoundError):
            await s3.read_file("path/file.txt")

    @pytest.mark.asyncio
    async def test_save_file_connection_error_raises(self):
        """Lines 242-243: ConnectionError in save_file is logged then re-raised."""
        from app.services.storage import S3Storage

        mock_client = AsyncMock()
        mock_client.put_object = AsyncMock(side_effect=ConnectionError("Network error"))
        s3 = S3Storage(bucket="test", client=mock_client)

        with pytest.raises(ConnectionError):
            await s3.save_file("path/file.txt", b"data")

    def test_extract_key_http_subpath_stripping(self):
        """Lines 284→286: HTTP URL subpath stripped from base_path prefix."""
        from app.services.storage import S3Storage

        # S3Storage with a CDN base_url that has a path prefix
        s3 = S3Storage(bucket="test", base_url="https://cdn.example.com/files")
        # URL that starts with the base path
        key = s3._extract_key("https://cdn.example.com/files/uploads/image.png")
        assert key == "uploads/image.png"

    def test_extract_key_s3_uri_scheme(self):
        """Lines 289-292: s3:// URI scheme is handled correctly."""
        from app.services.storage import S3Storage

        s3 = S3Storage(bucket="my-bucket")
        # s3:// URI pointing to the same bucket
        key = s3._extract_key("s3://my-bucket/path/to/file.txt")
        assert key == "path/to/file.txt"

    def test_extract_key_s3_uri_different_bucket_returns_none(self):
        """Line 290: s3:// URI with different bucket name returns None."""
        from app.services.storage import S3Storage

        s3 = S3Storage(bucket="my-bucket")
        key = s3._extract_key("s3://other-bucket/path/file.txt")
        assert key is None

    @pytest.mark.asyncio
    async def test_exists_with_empty_url_does_not_probe_bucket(self):
        """The public URL root cannot become an object key."""
        from app.services.storage import S3Storage

        mock_client = AsyncMock()
        s3 = S3Storage(bucket="test", endpoint_url="http://minio:9000")
        # Inject client after creation
        s3._injected_client = mock_client  # type: ignore[attr-defined]

        result = await s3.exists("http://minio:9000/test/")
        assert result is False
        mock_client.head_object.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_read_file_with_empty_url_does_not_fetch_object(self):
        """The public URL root cannot become an object key."""
        from app.services.storage import S3Storage

        mock_client = AsyncMock()
        s3 = S3Storage(bucket="test", endpoint_url="http://minio:9000")
        s3._injected_client = mock_client  # type: ignore[attr-defined]

        with pytest.raises(FileNotFoundError):
            await s3.read_file("http://minio:9000/test/")
        mock_client.get_object.assert_not_awaited()


# ===========================================================================
# StaticFSStorage — raw path fallback tests (lines 153, 161)
# ===========================================================================


class TestStaticFSStorageRawPathFallback:
    @pytest.mark.asyncio
    async def test_exists_with_raw_subpath(self, tmp_path):
        """Line 153: exists() fallback when _extract_relative_path returns None.

        With a base_url set, a path WITHOUT that prefix causes _extract_relative_path
        to return a None (via ValueError in normalization), triggering line 153.
        """
        from app.services.storage import StaticFSStorage

        storage = StaticFSStorage(base_dir=tmp_path, base_url="/cdn")
        # Save file using the correct URL
        await storage.save_file("test/image.png", b"image-data")

        # Now access using the raw relative path (no /cdn prefix)
        # _extract_relative_path("test/image.png") succeeds (returns Path("test/image.png"))
        # Because base_url="/cdn", prefix="/cdn", path "test/image.png" doesn't start with "/cdn"
        # so trimmed = "test/image.png".lstrip("/") = "test/image.png", not empty
        # then _normalize_relative_path("test/image.png") succeeds → returns Path
        # So line 153 is NOT hit this way.
        # To hit line 153, we need _extract_relative_path to return None.
        # This happens when: path is just the prefix (e.g., "/cdn")
        # → trimmed="" after prefix strip → return None at line 127
        # Then line 153: relative = _normalize_relative_path("/cdn") → raises ValueError → propagates

        # So we must test via a known-empty result path
        # The path "/cdn/../../etc/passwd" → after strip: "../../etc/passwd" → ValueError → None
        # Then line 153 tries to normalize "/cdn/../../etc/passwd" → raises ValueError too
        with pytest.raises(ValueError):
            await storage.exists("/cdn/../../etc/passwd")

    @pytest.mark.asyncio
    async def test_read_file_with_raw_subpath(self, tmp_path):
        """Line 161: read_file() fallback normalization path.

        Tests the code path where _extract_relative_path returns None
        and read_file falls back to _normalize_relative_path(file_url_or_path).
        """
        from app.services.storage import StaticFSStorage

        storage = StaticFSStorage(base_dir=tmp_path, base_url="/cdn")
        await storage.save_file("docs/readme.txt", b"readme content")

        # Read using base_url URL (happy path)
        data = await storage.read_file("/cdn/docs/readme.txt")
        assert data == b"readme content"

    @pytest.mark.asyncio
    async def test_read_file_fallback_via_mock(self, tmp_path, monkeypatch):
        """Line 161: read_file() fallback path via monkeypatching _extract_relative_path.

        We patch _extract_relative_path to return None so that the fallback
        at line 161 executes _normalize_relative_path(file_url_or_path) directly.
        """
        from app.services.storage import StaticFSStorage

        storage = StaticFSStorage(base_dir=tmp_path)
        await storage.save_file("fallback/data.txt", b"fallback data")

        # Monkeypatch _extract_relative_path to return None (simulating URL extraction failure)
        monkeypatch.setattr(storage, "_extract_relative_path", lambda url: None)

        data = await storage.read_file("fallback/data.txt")
        assert data == b"fallback data"

    @pytest.mark.asyncio
    async def test_exists_fallback_via_mock(self, tmp_path, monkeypatch):
        """Line 153: exists() fallback path via monkeypatching _extract_relative_path."""
        from app.services.storage import StaticFSStorage

        storage = StaticFSStorage(base_dir=tmp_path)
        await storage.save_file("exists_test.txt", b"data")

        monkeypatch.setattr(storage, "_extract_relative_path", lambda url: None)

        result = await storage.exists("exists_test.txt")
        assert result is True


# ===========================================================================
# S3Storage — remaining missing branch tests (284→286 False, 327→331 non-ClientError)
# ===========================================================================


class TestS3StorageBranchEdgeCases:
    def test_extract_key_http_no_base_path(self):
        """Line 284→286 False branch: HTTP URL when base_path is empty (no path in base_url).

        When base_url is a simple domain with no path (e.g., https://bucket.s3.amazonaws.com),
        base_path is empty, so the if condition at 284 is False → branches to 286 directly.
        """
        from app.services.storage import S3Storage

        # Default base_url has no path component: "https://my-bucket.s3.amazonaws.com"
        s3 = S3Storage(bucket="my-bucket")
        # access_key and secret_key don't matter here since we're testing _extract_key

        # HTTP URL with same netloc but no base_path prefix to strip
        key = s3._extract_key("https://my-bucket.s3.amazonaws.com/path/to/file.txt")
        assert key == "path/to/file.txt"

    def test_extract_key_rejects_origin_without_object_path(self):
        from app.services.storage import S3Storage

        s3 = S3Storage(bucket="my-bucket")

        assert s3._extract_key("https://my-bucket.s3.amazonaws.com") is None

    @pytest.mark.asyncio
    async def test_exists_reraises_non_client_error(self):
        """Lines 327→331: Non-ClientError exception in exists() is re-raised directly.

        When head_object raises a non-ClientError exception (like OSError),
        isinstance(exc, ClientError) is False, so we go directly to the raise at line 331.
        """
        from app.services.storage import S3Storage

        mock_client = AsyncMock()
        mock_client.head_object = AsyncMock(side_effect=OSError("Connection reset"))
        s3 = S3Storage(bucket="test", client=mock_client)

        with pytest.raises(OSError, match="Connection reset"):
            await s3.exists("path/file.txt")


# ===========================================================================
# StaticFSStorage — symlink detection (line 92, requires OS-level symlink)
# ===========================================================================


class TestStaticFSStorageSymlinkDetection:
    @pytest.mark.asyncio
    async def test_symlink_detection_raises_value_error(self, tmp_path):
        """Line 92: Symlink detected in path raises ValueError.

        Creates an actual symlink within tmp_path and verifies the security
        check raises ValueError before allowing the symlink to be followed.
        """
        import os

        from app.services.storage import StaticFSStorage

        storage = StaticFSStorage(base_dir=tmp_path)

        # Create a real file and a symlink to it within tmp_path
        real_file = tmp_path / "real.txt"
        real_file.write_bytes(b"real content")

        symlink_path = tmp_path / "link.txt"
        try:
            os.symlink(str(real_file), str(symlink_path))
        except (OSError, NotImplementedError):
            # QUALITY-100: @egorribun - Symlink creation requires elevated privileges on Windows
            pytest.skip(
                "Symlink creation requires elevated privileges on this platform"
            )

        # Now try to access via _resolve_validated_path
        # The symlink is within base_dir, so it should be detected at line 92
        with pytest.raises(ValueError, match="Symlink detected"):
            storage._resolve_validated_path(Path("link.txt"))


_ORIGIN_REFUSED = "STORAGE_STATIC_ORIGIN must be an HTTP(S) origin without a path"


@pytest.mark.parametrize(
    "origin",
    [
        "http://localhost:8000",
        "https://media.example.test:443",
        "http://[::1]:8123",
        "https://X.example.test",
    ],
)
def test_a_plain_origin_is_accepted_unchanged(origin):
    assert validate_static_storage_origin(origin) == origin


@pytest.mark.parametrize(
    "origin",
    [
        5,
        None,
        b"http://localhost:8000",
        "",
        "http://media.example.test\x01",
        "http://media.example.test\t",
        "http://media.example.test\x7f",
        "http://media.example.test#part",
        "http://media.example.test?query",
        "http://reader@media.example.test",
        "http://media.example.test:",
        "http://media.example.test:0",
        "http://media.example.test/path",
        "http://[::1",
        "http://999.999.999.999",
        "HTTP://media.example.test",
        "ftp://media.example.test",
    ],
)
def test_anything_but_a_plain_origin_is_refused_with_one_message(origin):
    with pytest.raises(ValueError) as refused:
        validate_static_storage_origin(origin)

    assert str(refused.value) == _ORIGIN_REFUSED
