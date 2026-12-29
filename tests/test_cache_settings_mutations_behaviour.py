"""Behaviour tests for cache backend settings validation."""

from __future__ import annotations

import pytest
from pydantic import ValidationError

from app.core.config.cache import CacheSettings


def test_cache_backend_rejects_removed_nats_option_with_exact_error() -> None:
    with pytest.raises(ValidationError) as exc_info:
        CacheSettings(cache_backend="nats")

    assert "CACHE_BACKEND must be redis, memory, tiered, or none" in str(exc_info.value)
    for backend in ("redis", "memory", "tiered", "none"):
        assert CacheSettings(cache_backend=backend).cache_backend == backend
