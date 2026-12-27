#!/usr/bin/env python3
"""Custom AST Linter for NotificationService DI exclusivity.

Enforces that:
1. NotificationService is imported ONLY from 'app.core.di.content' (or from
   its definition module 'app.services.notification_service' inside verified
   exempt DI/service wiring files).
2. Only 'app/core/di/content.py' may declare a Dishka '@provide' method
   returning NotificationService.
"""

from __future__ import annotations

import ast
import os
import sys

AUTHORIZED_PROVIDER_FILE = "app/core/di/content.py"

ALLOWED_IMPORT_SOURCES = {
    "app.core.di.content",
}

# Verified files allowed to import NotificationService directly from its
# definition module for Dishka wiring or type annotations.
EXEMPT_FILES = {
    AUTHORIZED_PROVIDER_FILE,
    "app/core/di/users.py",
    "app/services/user_service.py",
    "app/services/user/profile_service.py",
}


def _is_provide_decorator(decorator: ast.expr) -> bool:
    target = decorator.func if isinstance(decorator, ast.Call) else decorator
    if isinstance(target, ast.Name):
        return target.id == "provide"
    if isinstance(target, ast.Attribute):
        return target.attr == "provide"
    return False


def _annotation_references_notification_service(annotation: ast.expr | None) -> bool:
    if annotation is None:
        return False
    for node in ast.walk(annotation):
        if isinstance(node, ast.Name) and node.id == "NotificationService":
            return True
        if isinstance(node, ast.Attribute) and node.attr == "NotificationService":
            return True
        if isinstance(node, ast.Constant) and isinstance(node.value, str):
            # Handle stringified forward references such as "NotificationService"
            # or "AsyncIterator[NotificationService]".
            try:
                parsed = ast.parse(node.value, mode="eval").body
            except SyntaxError:  # RZ-22-01
                continue
            if _annotation_references_notification_service(parsed):
                return True
    return False


def check_file(filepath: str, *, root: str | None = None) -> list[str]:
    """Parse python file and check NotificationService import & DI provider rules."""
    base = root if root is not None else os.getcwd()
    normalized_path = os.path.relpath(filepath, base).replace("\\", "/")

    with open(filepath, encoding="utf-8") as f:
        try:
            tree = ast.parse(f.read(), filename=filepath)
        except SyntaxError as e:  # RZ-22-01
            return [f"{normalized_path}: SyntaxError: {e}"]

    violations: list[str] = []
    for node in ast.walk(tree):
        # Check 'from module import name'
        if isinstance(node, ast.ImportFrom):
            if node.module:
                for alias in node.names:
                    if alias.name == "NotificationService":
                        if node.module not in ALLOWED_IMPORT_SOURCES:
                            if (
                                normalized_path in EXEMPT_FILES
                                and node.module == "app.services.notification_service"
                            ):
                                continue

                            violations.append(
                                f"{normalized_path}:{node.lineno}: "
                                f"Forbidden import of NotificationService from '{node.module}'. "
                                f"NotificationService must only be imported from 'app.core.di.content'."
                            )

        # Check 'import module'
        elif isinstance(node, ast.Import):
            for alias in node.names:
                if alias.name.endswith("NotificationService"):
                    violations.append(
                        f"{normalized_path}:{node.lineno}: "
                        f"Direct import of '{alias.name}' is forbidden. "
                        f"NotificationService must be imported using "
                        f"'from app.core.di.content import NotificationService'."
                    )

        # Check '@provide' methods returning NotificationService outside app/core/di/content.py
        elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            if (
                normalized_path != AUTHORIZED_PROVIDER_FILE
                and any(_is_provide_decorator(dec) for dec in node.decorator_list)
                and _annotation_references_notification_service(node.returns)
            ):
                violations.append(
                    f"{normalized_path}:{node.lineno}: "
                    f"Duplicate @provide for NotificationService in '{node.name}'. "
                    f"Only '{AUTHORIZED_PROVIDER_FILE}' may provide NotificationService."
                )

    return violations


def main() -> None:
    targets = sys.argv[1:] or ["app"]

    filepaths: list[str] = []
    missing_targets: list[str] = []
    for target in targets:
        if os.path.isdir(target):
            for root, _, files in os.walk(target):
                for file in sorted(files):
                    if file.endswith(".py"):
                        filepaths.append(os.path.join(root, file))
        elif os.path.isfile(target):
            if target.endswith(".py"):
                filepaths.append(target)
        else:
            missing_targets.append(target)

    if missing_targets:
        print("AST Linter: Target path does not exist:", file=sys.stderr)
        for missing_target in missing_targets:
            print(f"  {missing_target}", file=sys.stderr)
        sys.exit(1)

    if not filepaths:
        print("AST Linter: No Python files found to check.", file=sys.stderr)
        sys.exit(1)

    all_violations: list[str] = []
    for filepath in filepaths:
        all_violations.extend(check_file(filepath))

    if all_violations:
        print(
            "AST Linter: Found NotificationService rule violations (TD-33-08):",
            file=sys.stderr,
        )
        for violation in all_violations:
            print(f"  {violation}", file=sys.stderr)
        sys.exit(1)

    print(
        "AST Linter: All NotificationService imports and providers conform to TD-33-08."
    )
    sys.exit(0)


if __name__ == "__main__":
    main()
