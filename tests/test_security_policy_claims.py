"""SECURITY.md may name a function as a protection only if the application uses it."""

from __future__ import annotations

import ast
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
# A function written as code in the policy: `name()` or `Owner.name()`.
_NAMED_CALL = re.compile(r"`(?:\w+\.)*(\w+)\(\)`")


def _referenced_names() -> set[str]:
    """Return every name that code under app/ reads.

    A definition and an import are not uses, so a function nothing calls is not
    in this set even while its module still exports it.
    """

    names: set[str] = set()
    for path in sorted((ROOT / "app").rglob("*.py")):
        for node in ast.walk(ast.parse(path.read_bytes())):
            if isinstance(node, ast.Name):
                names.add(node.id)
            elif isinstance(node, ast.Attribute):
                names.add(node.attr)
    return names


def test_every_function_the_security_policy_names_is_used_by_the_application() -> None:
    policy = (ROOT / "SECURITY.md").read_text(encoding="utf-8")
    named = set(_NAMED_CALL.findall(policy))

    assert named, "the pattern no longer finds the functions the policy names"
    assert named - _referenced_names() == set()
