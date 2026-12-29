"""Structural checks for API validation, app entrypoint, loaders, and audit repository."""

from __future__ import annotations

import ast
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent


def _parse(rel_path: str) -> ast.Module:
    source = (REPO_ROOT / rel_path).read_text(encoding="utf-8")
    return ast.parse(source, filename=rel_path)


def test_validation_module_has_no_unused_typevar_or_uuid_import() -> None:
    tree = _parse("app/api/validation.py")
    imported_names: set[str] = set()
    assigned_names: set[str] = set()

    for node in tree.body:
        if isinstance(node, ast.Import):
            imported_names.update(alias.asname or alias.name for alias in node.names)
        elif isinstance(node, ast.ImportFrom):
            imported_names.update(alias.asname or alias.name for alias in node.names)
        elif isinstance(node, ast.Assign):
            assigned_names.update(
                target.id for target in node.targets if isinstance(target, ast.Name)
            )

    assert "TypeVar" not in imported_names
    assert "T" not in assigned_names
    assert "uuid" not in imported_names


def test_raise_not_found_omits_unused_resource_id_parameter() -> None:
    tree = _parse("app/api/validation.py")
    func = next(
        node
        for node in tree.body
        if isinstance(node, ast.FunctionDef) and node.name == "raise_not_found"
    )
    param_names = [
        arg.arg for arg in func.args.posonlyargs + func.args.args + func.args.kwonlyargs
    ]
    assert "resource_id" not in param_names


def test_app_callers_do_not_pass_resource_id_to_raise_not_found() -> None:
    offenders: list[str] = []
    for path in sorted((REPO_ROOT / "app").rglob("*.py")):
        tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
        for node in ast.walk(tree):
            if (
                isinstance(node, ast.Call)
                and isinstance(node.func, ast.Name)
                and node.func.id == "raise_not_found"
            ):
                if any(kw.arg == "resource_id" for kw in node.keywords):
                    offenders.append(f"{path.relative_to(REPO_ROOT)}:{node.lineno}")

    assert offenders == []


def test_main_module_omits_unused_logger_and_scanner_reexport() -> None:
    tree = _parse("app/main.py")
    imported_names: set[str] = set()
    assigned_names: set[str] = set()
    exported_names: set[str] = set()

    for node in tree.body:
        if isinstance(node, ast.ImportFrom):
            imported_names.update(alias.asname or alias.name for alias in node.names)
        elif isinstance(node, ast.Assign):
            for target in node.targets:
                if isinstance(target, ast.Name):
                    assigned_names.add(target.id)
                    if target.id == "__all__" and isinstance(node.value, ast.List):
                        exported_names.update(
                            elt.value
                            for elt in node.value.elts
                            if isinstance(elt, ast.Constant)
                            and isinstance(elt.value, str)
                        )

    assert "get_logger" not in imported_names
    assert "_logger" not in assigned_names
    assert "_scan_for_malware" not in imported_names
    assert "scan_for_malware" not in assigned_names
    assert "scan_for_malware" not in exported_names


def test_user_loaders_omits_unused_list_load_options() -> None:
    tree = _parse("app/models/user_loaders.py")
    assigned_names: set[str] = set()

    for node in tree.body:
        if isinstance(node, ast.Assign):
            assigned_names.update(
                target.id for target in node.targets if isinstance(target, ast.Name)
            )
        elif isinstance(node, ast.AnnAssign) and isinstance(node.target, ast.Name):
            assigned_names.add(node.target.id)

    assert "USER_LIST_LOAD_OPTIONS" not in assigned_names


def test_audit_repository_omits_unused_list_and_batch_methods() -> None:
    tree = _parse("app/repositories/audit_repository.py")
    repo_cls = next(
        node
        for node in tree.body
        if isinstance(node, ast.ClassDef) and node.name == "AuditRepository"
    )
    methods = {
        node.name
        for node in repo_cls.body
        if isinstance(node, ast.FunctionDef | ast.AsyncFunctionDef)
    }
    assert "list_logs" not in methods
    assert "batch_create" not in methods
