from __future__ import annotations

import sys
import tomllib
from pathlib import Path
from typing import Any

# TD-NEW-005: Budget for mypy overrides.
# We currently have 9 [[tool.mypy.overrides]] blocks that weaken strict typing
# or error checks. This budget should be decreased over time as the codebase
# becomes fully strictly typed.
OVERRIDE_BUDGET = 9

# Strict-mode boolean flags whose `False` value weakens type checking.
WEAKENING_FALSE_FLAGS = (
    "disallow_untyped_defs",
    "disallow_incomplete_defs",
    "check_untyped_defs",
    "disallow_any_generics",
    "warn_return_any",
    "warn_unreachable",
    "warn_unused_ignores",
    "no_implicit_optional",
    "strict_equality",
)


def is_relaxed_override(override: dict[str, Any]) -> bool:
    """Return True when a mypy override weakens strictness or disables errors.

    Third-party stub directives (`ignore_missing_imports`, `follow_untyped_imports`)
    are intentionally excluded so adding missing stub declarations does not consume
    the strictness budget.
    """
    if override.get("ignore_errors") is True:
        return True
    disabled = override.get("disable_error_code")
    if isinstance(disabled, str) and disabled.strip():
        return True
    if isinstance(disabled, list) and len(disabled) > 0:
        return True
    return any(override.get(flag) is False for flag in WEAKENING_FALSE_FLAGS)


def count_relaxed_overrides(data: dict[str, Any]) -> int:
    overrides = data.get("tool", {}).get("mypy", {}).get("overrides", [])
    return sum(
        1
        for entry in overrides
        if isinstance(entry, dict) and is_relaxed_override(entry)
    )


def main(pyproject_path: Path | None = None) -> int:
    target = pyproject_path or Path("pyproject.toml")
    with target.open("rb") as f:
        data = tomllib.load(f)

    count = count_relaxed_overrides(data)
    if count > OVERRIDE_BUDGET:
        print(f"::error::Mypy overrides budget exceeded: {count} > {OVERRIDE_BUDGET}")
        return 1

    print(f"OK: {count} relaxed mypy overrides (budget: {OVERRIDE_BUDGET})")
    return 0


if __name__ == "__main__":
    sys.exit(main())
