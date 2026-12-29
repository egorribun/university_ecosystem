import importlib.util
import os
import sys
import time
from collections.abc import AsyncIterator
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from prometheus_client import REGISTRY

import app.auth.rbac as rbac


@pytest.fixture(autouse=True)
async def reset_spicedb_state() -> AsyncIterator[None]:
    """Reset process-global SpiceDB state around breaker/cache tests."""
    await rbac._spicedb_breaker.reset()
    rbac._permission_cache.clear()
    try:
        yield
    finally:
        await rbac._spicedb_breaker.reset()
        rbac._permission_cache.clear()


@pytest.mark.asyncio
async def test_rbac_fork_registration_unix():
    """Test register_at_fork registration in an isolated module load."""
    assert rbac.__file__ is not None
    original_checker = rbac.PermissionChecker
    metrics_before = {
        metric.name
        for metric in REGISTRY.collect()
        if "spicedb_permission" in metric.name
    }
    module_name = "app.auth.rbac_fork_registration_isolated"
    spec = importlib.util.spec_from_file_location(module_name, rbac.__file__)
    assert spec is not None and spec.loader is not None
    loaded = importlib.util.module_from_spec(spec)
    sys.modules[module_name] = loaded
    try:
        with (
            patch.object(os, "register_at_fork", create=True) as mock_register,
            patch("prometheus_client.Counter", return_value=MagicMock()),
        ):
            spec.loader.exec_module(loaded)

        mock_register.assert_called_once_with(
            after_in_child=loaded._reset_cache_after_fork
        )
        loaded._permission_cache["dummy_key"] = (True, time.monotonic())
        loaded._reset_cache_after_fork()
        assert len(loaded._permission_cache) == 0
    finally:
        sys.modules.pop(module_name, None)

    metrics_after = {
        metric.name
        for metric in REGISTRY.collect()
        if "spicedb_permission" in metric.name
    }
    assert rbac.PermissionChecker is original_checker
    assert metrics_after == metrics_before


@pytest.mark.asyncio
async def test_rbac_spicedb_imports_absent():
    """Test ImportError handling when grpc/authzed is missing."""
    # Patch sys.modules to raise ImportError for grpc.aio
    with patch.dict("sys.modules", {"grpc": None, "grpc.aio": None}):
        checker = rbac.PermissionChecker(channel=MagicMock())
        with pytest.raises(rbac.SpiceDBUnavailableError) as exc_info:
            await checker.check_permission("semester", "current", "admin", "user-123")
        assert "grpc is not installed" in str(exc_info.value)


@pytest.mark.asyncio
async def test_rbac_check_admin():
    """Test check_admin proxy method calling check_permission."""
    checker = rbac.PermissionChecker(channel=MagicMock())
    with patch.object(
        checker, "check_permission", new_callable=AsyncMock
    ) as mock_check:
        mock_check.return_value = True
        res = await checker.check_admin("user-123")
        assert res is True
        mock_check.assert_awaited_once_with(
            resource_type="semester",
            resource_id="current",
            permission="admin",
            user_id="user-123",
        )


@pytest.mark.asyncio
async def test_rbac_cache_eviction_and_fallback():
    """Test LRU eviction logic and fallback cache behaviour on SpiceDB failures."""
    # Temporarily set max size to 2 for testing popitem
    with patch("app.auth.rbac._PERMISSION_CACHE_MAX_SIZE", 2):
        # Set up mock authzed modules
        mock_stub = MagicMock()
        mock_stub.CheckPermission = AsyncMock()

        # CheckPermissionResponse mock
        mock_resp_true = MagicMock()
        mock_resp_true.permissionship = 1  # HAS_PERMISSION

        mock_resp_false = MagicMock()
        mock_resp_false.permissionship = 0

        # Stub definitions
        MockRequest = MagicMock()
        MockResponse = MagicMock()
        MockResponse.PERMISSIONSHIP_HAS_PERMISSION = 1
        MockObjectRef = MagicMock()
        MockSubjectRef = MagicMock()

        authzed_v1 = MagicMock()
        authzed_v1.CheckPermissionRequest = MockRequest
        authzed_v1.CheckPermissionResponse = MockResponse
        authzed_v1.ObjectReference = MockObjectRef
        authzed_v1.SubjectReference = MockSubjectRef
        authzed_v1.PermissionsServiceStub = MagicMock(return_value=mock_stub)

        with patch.dict(
            "sys.modules",
            {
                "authzed": MagicMock(),
                "authzed.api": MagicMock(),
                "authzed.api.v1": authzed_v1,
            },
        ):
            checker = rbac.PermissionChecker(channel=MagicMock())

            # Reset cache
            rbac._permission_cache.clear()

            # 1. First check -> True (added to cache)
            mock_stub.CheckPermission.return_value = mock_resp_true
            res1 = await checker.check_permission("r", "1", "p", "u1")
            assert res1 is True

            # 2. Second check -> False (added to cache)
            mock_stub.CheckPermission.return_value = mock_resp_false
            res2 = await checker.check_permission("r", "2", "p", "u1")
            assert res2 is False

            # Cache length is now 2
            assert len(rbac._permission_cache) == 2

            # 3. Third check -> True (triggers eviction of the first key "r:1")
            mock_stub.CheckPermission.return_value = mock_resp_true
            res3 = await checker.check_permission("r", "3", "p", "u1")
            assert res3 is True
            assert len(rbac._permission_cache) == 2
            # Key 1 was evicted
            assert ("u1", "r", "1", "p", "", "") not in rbac._permission_cache

            # 4. Outage fallback check (True/Positive cache key still valid)
            # Make CheckPermission raise error
            mock_stub.CheckPermission.side_effect = Exception("SpiceDB outage")
            # "r:3" is cached as True
            fallback_res = await checker.check_permission("r", "3", "p", "u1")
            assert fallback_res is True  # Serves from cache

            # 5. Outage fallback check (False/Negative cache key still valid)
            # "r:2" is cached as False
            fallback_res2 = await checker.check_permission("r", "2", "p", "u1")
            assert fallback_res2 is False  # Serves from cache

            # 6. Outage fallback check (Expired cache entries)
            # Manually expire "r:3" in cache by setting time to 1 hour ago
            rbac._permission_cache[("u1", "r", "3", "p", "", "")] = (
                True,
                time.monotonic() - 3600,
            )
            with pytest.raises(rbac.SpiceDBUnavailableError):
                await checker.check_permission("r", "3", "p", "u1")

            # 7. Outage fallback check (No cache entry at all)
            with pytest.raises(rbac.SpiceDBUnavailableError):
                await checker.check_permission("r", "999", "p", "u1")
