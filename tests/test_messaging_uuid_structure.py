"""Structural checks for unused messaging module and duplicate UUIDv7 tests."""

from __future__ import annotations

import ast
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent


def _class_methods(rel_path: str, class_name: str) -> set[str]:
    source = (REPO_ROOT / rel_path).read_text(encoding="utf-8")
    tree = ast.parse(source, filename=rel_path)
    target = next(
        node
        for node in tree.body
        if isinstance(node, ast.ClassDef) and node.name == class_name
    )
    return {
        node.name
        for node in target.body
        if isinstance(node, ast.FunctionDef | ast.AsyncFunctionDef)
    }


def test_unused_nats_messaging_service_module_is_absent() -> None:
    assert not (REPO_ROOT / "app/services/nats_messaging.py").exists()


def test_uuid7_extraction_suite_omits_duplicate_generation_checks() -> None:
    canonical = _class_methods("tests/test_utils_uuid_v7.py", "TestGenerateUuid7")
    extraction = _class_methods("tests/test_uuid7_extraction.py", "TestGenerateUuidV7")

    duplicates = sorted(
        canonical & extraction & {"test_returns_uuid_instance", "test_version_is_7"}
    )
    assert duplicates == []
