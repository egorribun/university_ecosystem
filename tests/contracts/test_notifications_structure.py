"""Structural checks for notification delivery imports and parameters."""

from __future__ import annotations

import ast
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent


def _parse(rel_path: str) -> ast.Module:
    source = (REPO_ROOT / rel_path).read_text(encoding="utf-8")
    return ast.parse(source, filename=rel_path)


def test_notification_delivery_has_no_redundant_uuid_aliases() -> None:
    tree = _parse("app/services/notifications/delivery.py")
    aliases: list[str] = []

    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                if alias.name == "uuid" and alias.asname is not None:
                    aliases.append(f"{alias.asname}:{node.lineno}")

    assert aliases == []


def test_create_notifications_for_users_omits_overwritten_tag_parameter() -> None:
    tree = _parse("app/services/notifications/delivery.py")
    func = next(
        node
        for node in tree.body
        if isinstance(node, ast.AsyncFunctionDef)
        and node.name == "create_notifications_for_users"
    )
    param_names = [
        arg.arg for arg in func.args.posonlyargs + func.args.args + func.args.kwonlyargs
    ]
    assert "tag" not in param_names


def test_app_callers_do_not_pass_tag_to_create_notifications_for_users() -> None:
    offenders: list[str] = []
    for path in sorted((REPO_ROOT / "app").rglob("*.py")):
        tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
        for node in ast.walk(tree):
            if (
                isinstance(node, ast.Call)
                and isinstance(node.func, ast.Name)
                and node.func.id == "create_notifications_for_users"
            ):
                if any(kw.arg == "tag" for kw in node.keywords):
                    offenders.append(f"{path.relative_to(REPO_ROOT)}:{node.lineno}")

    assert offenders == []
