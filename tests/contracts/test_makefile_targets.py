"""Contract test ensuring Makefile .PHONY declarations and rules agree."""

from __future__ import annotations

import re
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
MAKEFILE = ROOT / "Makefile"


def _strip_shell_comment(line: str) -> str:
    in_single = False
    in_double = False
    escaped = False
    for index, char in enumerate(line):
        if escaped:
            escaped = False
            continue
        if char == "\\" and not in_single:
            escaped = True
            continue
        if char == "'" and not in_double:
            in_single = not in_single
            continue
        if char == '"' and not in_single:
            in_double = not in_double
            continue
        if char == "#" and not in_single and not in_double:
            return line[:index]
    return line


def _active_recipe_lines(recipe: str) -> list[str]:
    active: list[str] = []
    for raw_line in recipe.splitlines():
        command = raw_line.strip().lstrip("@-+").strip()
        command = _strip_shell_comment(command).strip()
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


@pytest.mark.parametrize(
    "recipe",
    [
        "",
        "\t# npm run typecheck --prefix $(FRONTEND_DIR)\n",
        "\t@# npm run typecheck --prefix $(FRONTEND_DIR)\n",
        "\t@echo npm run typecheck --prefix $(FRONTEND_DIR)\n",
        '\techo "npm run typecheck --prefix $(FRONTEND_DIR)"\n',
        "\ttrue # npm run typecheck --prefix $(FRONTEND_DIR)\n",
    ],
)
def test_frontend_typecheck_check_rejects_comments_and_echo_lines(recipe: str) -> None:
    with pytest.raises(AssertionError):
        _assert_frontend_typecheck_recipe(recipe)
