"""Structural checks for chat query imports and repository lookup signatures."""

from __future__ import annotations

import ast
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent


def _parse(rel_path: str) -> ast.Module:
    source = (REPO_ROOT / rel_path).read_text(encoding="utf-8")
    return ast.parse(source, filename=rel_path)


def _imported_names(nodes: list[ast.stmt]) -> set[str]:
    names: set[str] = set()
    for node in nodes:
        if isinstance(node, ast.ImportFrom):
            for alias in node.names:
                names.add(alias.asname or alias.name)
        elif isinstance(node, ast.Import):
            for alias in node.names:
                names.add(alias.asname or alias.name)
    return names


def test_chat_query_service_has_no_duplicate_type_checking_imports() -> None:
    tree = _parse("app/services/chat/query_service.py")
    type_checking_names: set[str] = set()
    top_level_names: set[str] = set()

    for node in tree.body:
        if (
            isinstance(node, ast.If)
            and isinstance(node.test, ast.Name)
            and node.test.id == "TYPE_CHECKING"
        ):
            type_checking_names.update(_imported_names(node.body))
        elif isinstance(node, ast.Import | ast.ImportFrom):
            top_level_names.update(_imported_names([node]))

    duplicates = sorted(type_checking_names & top_level_names)
    assert duplicates == []


def test_chat_repository_get_by_id_accepts_only_chat_id() -> None:
    tree = _parse("app/repositories/chat_repository.py")
    repo_cls = next(
        node
        for node in tree.body
        if isinstance(node, ast.ClassDef) and node.name == "ChatRepository"
    )
    get_by_id = next(
        node
        for node in repo_cls.body
        if isinstance(node, ast.AsyncFunctionDef) and node.name == "get_by_id"
    )
    all_params = [arg.arg for arg in get_by_id.args.posonlyargs + get_by_id.args.args]
    kwonly_params = [arg.arg for arg in get_by_id.args.kwonlyargs]

    assert all_params == ["self", "chat_id"]
    assert kwonly_params == []


def test_app_callers_do_not_pass_legacy_chat_get_by_id_options() -> None:
    offenders: list[str] = []
    for path in sorted((REPO_ROOT / "app").rglob("*.py")):
        tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
        for node in ast.walk(tree):
            if (
                isinstance(node, ast.Call)
                and isinstance(node.func, ast.Attribute)
                and node.func.attr == "get_by_id"
            ):
                bad_keywords = {
                    kw.arg
                    for kw in node.keywords
                    if kw.arg in {"load_messages", "user_id"}
                }
                if bad_keywords or len(node.args) > 1:
                    offenders.append(f"{path.relative_to(REPO_ROOT)}:{node.lineno}")

    assert offenders == []
