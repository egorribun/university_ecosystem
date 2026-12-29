"""Contract test ensuring Makefile .PHONY declarations and rules agree."""

from __future__ import annotations

import re
from pathlib import Path

from tests.helpers.comment_stripping import strip_hash_comments

ROOT = Path(__file__).resolve().parents[2]
MAKEFILE = ROOT / "Makefile"


def _active_recipe_lines(recipe: str) -> list[str]:
    active: list[str] = []
    for raw_line in recipe.splitlines():
        command = raw_line.strip().lstrip("@-+").strip()
        command = strip_hash_comments(command).strip()
        if not command or re.match(r"^echo(?:\s|$)", command):
            continue
        active.append(command)
    return active


def _assert_frontend_typecheck_recipe(recipe: str) -> None:
    active = _active_recipe_lines(recipe)
    assert any(
        re.match(
            r"^npm\s+run\s+typecheck\s+--prefix\s+\$\(FRONTEND_DIR\)(?:\s|$)", line
        )
        for line in active
    ), (
        "frontend-typecheck must execute npm run typecheck --prefix $(FRONTEND_DIR), "
        f"got {active!r}"
    )


def _makefile_targets() -> tuple[set[str], set[str], dict[str, str]]:
    text = MAKEFILE.read_text(encoding="utf-8")
    phony: set[str] = set()
    rules: dict[str, str] = {}
    current: str | None = None
    for line in text.splitlines():
        if line.startswith(".PHONY:"):
            phony.update(line.removeprefix(".PHONY:").split())
            current = None
            continue
        match = re.match(r"^([A-Za-z0-9_.-]+):(?!=)", line)
        if match and not line.startswith("\t"):
            current = match.group(1)
            rules[current] = ""
            continue
        if current is not None and line.startswith("\t"):
            rules[current] += line + "\n"
        elif line.strip() and not line.startswith("#"):
            current = None
    return phony, set(rules), rules


def test_every_phony_target_has_a_rule_and_every_rule_is_phony() -> None:
    phony, defined, _ = _makefile_targets()

    assert sorted(phony - defined) == []
    assert sorted(defined - phony) == []


def test_frontend_typecheck_target_runs_frontend_typecheck() -> None:
    phony, _, rules = _makefile_targets()

    assert "frontend-typecheck" in phony
    _assert_frontend_typecheck_recipe(rules["frontend-typecheck"])
