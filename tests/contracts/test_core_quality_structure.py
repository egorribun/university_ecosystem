"""Structural checks for core modules and coverage normalization helpers."""

from __future__ import annotations

import ast
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent


def _parse(rel_path: str) -> ast.Module:
    source = (REPO_ROOT / rel_path).read_text(encoding="utf-8")
    return ast.parse(source, filename=rel_path)


def test_security_headers_omits_obsolete_route_exemptions() -> None:
    source = (REPO_ROOT / "app/core/security_headers.py").read_text(encoding="utf-8")
    tree = ast.parse(source, filename="app/core/security_headers.py")

    exempt_paths: set[str] = set()
    for node in tree.body:
        if (
            isinstance(node, ast.AnnAssign)
            and isinstance(node.target, ast.Name)
            and node.target.id == "_CSP_EXEMPT_PATHS"
            and isinstance(node.value, ast.Call)
            and len(node.value.args) == 1
            and isinstance(node.value.args[0], ast.Set)
        ):
            exempt_paths.update(
                elt.value
                for elt in node.value.args[0].elts
                if isinstance(elt, ast.Constant) and isinstance(elt.value, str)
            )

    assert "/api/v1/health" not in exempt_paths
    assert "/api/v1/health/db" not in exempt_paths
    assert "/api/events/stream" not in source


def test_coverage_normalizer_omits_unused_tier0_suffix_helper() -> None:
    tree = _parse("scripts/quality/normalize_coverage_reports.py")
    funcs = {
        node.name
        for node in tree.body
        if isinstance(node, ast.FunctionDef | ast.AsyncFunctionDef)
    }
    assert "_tier0_source_suffixes" not in funcs
