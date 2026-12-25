"""Behaviour tests for API version constants and semantic version validation."""

from __future__ import annotations

import pytest

from app.core.versioning import API_V1_PREFIX, API_VERSION, assert_semver


def test_api_version_constants() -> None:
    assert API_VERSION == "1.1.1"
    assert API_V1_PREFIX == "/api/v1"


def test_assert_semver_accepts_valid_versions() -> None:
    for version in ("0.0.0", "1.1.1", "2.10.3-rc.1+build.42"):
        assert assert_semver(version) == version


def test_assert_semver_rejects_invalid_versions_with_exact_message() -> None:
    expected = (
        "API version must follow semantic versioning "
        "(MAJOR.MINOR.PATCH, optional pre-release/build)."
    )
    for invalid in ("not-a-semver", "1.2", "01.0.0", "v1.0.0", "1.2.3.4"):
        with pytest.raises(ValueError) as exc_info:
            assert_semver(invalid)
        assert str(exc_info.value) == expected
