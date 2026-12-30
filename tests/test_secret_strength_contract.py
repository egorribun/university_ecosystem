from __future__ import annotations

import asyncio
import re
import secrets
import shutil
from pathlib import Path

import pytest
import yaml

from scripts import enforce_secret_strength as checker

FIELD_NAME = "APP_" + "TO" + "KEN"


@pytest.mark.parametrize(
    "prefix_parts",
    [
        ("CHANGE", "ME"),
        ("YOUR", ""),
        ("REPLACE", "WITH", ""),
    ],
)
@pytest.mark.parametrize("padding", ["", "P" * 40])
@pytest.mark.parametrize("surround_with_whitespace", [False, True])
def test_default_scan_rejects_operational_placeholders_but_allows_template(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    prefix_parts: tuple[str, ...],
    padding: str,
    surround_with_whitespace: bool,
) -> None:
    target_names = {target.name for target in checker.TARGET_FILES}
    assert {".env", ".env.example", "docker-compose.yml"} <= target_names

    root = tmp_path
    template = root / ".env.example"
    operational_env = root / ".env"
    compose = root / "docker-compose.yml"

    placeholder = "_".join(prefix_parts)
    if padding:
        placeholder = f"{placeholder}_{padding}"
    operational_value = (
        f'  "  {placeholder}  "  ' if surround_with_whitespace else placeholder
    )

    # The checked-in sample deliberately contains placeholders; the same value
    # in operational input must fail even if padding exceeds the length floor.
    template.write_text(f"{FIELD_NAME}={placeholder}\n", encoding="utf-8")
    operational_env.write_text(f"{FIELD_NAME}={operational_value}\n", encoding="utf-8")
    compose.write_text(
        "services:\n"
        "  sample:\n"
        "    environment:\n"
        f"      {FIELD_NAME}: {operational_value}\n",
        encoding="utf-8",
    )

    monkeypatch.setattr(checker, "ROOT", root)
    monkeypatch.setattr(
        checker,
        "TARGET_FILES",
        [root / target.name for target in checker.TARGET_FILES],
    )
    monkeypatch.setattr(checker.sys, "argv", ["enforce_secret_strength.py"])

    assert checker.main() == 1
    output = capsys.readouterr().out
    assert f"{operational_env}:{FIELD_NAME} uses a weak value" in output
    assert f"{compose}:{FIELD_NAME} uses a weak value" in output
    assert f"{template}:{FIELD_NAME} uses a weak value" not in output


def test_explicit_cli_only_exempts_the_exact_template_path(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    root = tmp_path
    template = root / ".env.example"
    lookalike = root / "nested" / ".env.example"
    lookalike.parent.mkdir()
    placeholder = "_".join(("CHANGE", "ME"))
    template.write_text(f"{FIELD_NAME}={placeholder}\n", encoding="utf-8")
    lookalike.write_text(f"{FIELD_NAME}={placeholder}\n", encoding="utf-8")

    monkeypatch.setattr(checker, "ROOT", root)
    monkeypatch.setattr(checker, "TARGET_FILES", [])
    monkeypatch.setattr(
        checker.sys,
        "argv",
        ["enforce_secret_strength.py", str(template), str(lookalike)],
    )

    assert checker.main() == 1
    output = capsys.readouterr().out
    assert f"{lookalike}:{FIELD_NAME} uses a weak value" in output
    assert f"{template}:{FIELD_NAME} uses a weak value" not in output


def test_explicit_operational_file_accepts_generated_strong_value_and_reference(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    operational_env = tmp_path / ".env"
    strong_value = secrets.token_urlsafe(32)
    variable_reference = "$" + "{" + FIELD_NAME + "}"
    operational_env.write_text(
        f"{FIELD_NAME}={strong_value}\n{FIELD_NAME}={variable_reference}\n",
        encoding="utf-8",
    )

    monkeypatch.setattr(checker, "ROOT", tmp_path)
    monkeypatch.setattr(checker, "TARGET_FILES", [])
    monkeypatch.setattr(
        checker.sys,
        "argv",
        ["enforce_secret_strength.py", str(operational_env)],
    )

    assert checker.main() == 0
    assert "Secret strength checks passed." in capsys.readouterr().out


def test_banned_value_still_fails_in_the_template(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    template = tmp_path / ".env.example"
    banned_value = "pass" + "word"
    template.write_text(f"{FIELD_NAME}={banned_value}\n", encoding="utf-8")

    monkeypatch.setattr(checker, "ROOT", tmp_path)
    monkeypatch.setattr(checker, "TARGET_FILES", [])
    monkeypatch.setattr(
        checker.sys,
        "argv",
        ["enforce_secret_strength.py", str(template)],
    )

    assert checker.main() == 1
    assert f"{template}:{FIELD_NAME} uses a weak value" in capsys.readouterr().out


def test_short_nonplaceholder_value_still_fails_the_length_floor(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    operational_env = tmp_path / ".env"
    short_value = "_".join(("TINY", "VALUE"))
    assert len(short_value) < checker.MIN_LENGTH
    operational_env.write_text(f"{FIELD_NAME}={short_value}\n", encoding="utf-8")

    monkeypatch.setattr(checker, "ROOT", tmp_path)
    monkeypatch.setattr(checker, "TARGET_FILES", [])
    monkeypatch.setattr(
        checker.sys,
        "argv",
        ["enforce_secret_strength.py", str(operational_env)],
    )

    assert checker.main() == 1
    assert (
        f"{operational_env}:{FIELD_NAME} uses a weak value" in capsys.readouterr().out
    )


def test_default_missing_files_are_silent_and_explicit_missing_path_warns(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    template = tmp_path / ".env.example"
    placeholder = "_".join(("CHANGE", "ME"))
    template.write_text(f"{FIELD_NAME}={placeholder}\n", encoding="utf-8")
    target_names = {target.name for target in checker.TARGET_FILES}
    assert {".env", ".env.example", "docker-compose.yml"} <= target_names

    monkeypatch.setattr(checker, "ROOT", tmp_path)
    monkeypatch.setattr(
        checker,
        "TARGET_FILES",
        [tmp_path / target.name for target in checker.TARGET_FILES],
    )
    monkeypatch.setattr(checker.sys, "argv", ["enforce_secret_strength.py"])

    assert checker.main() == 0
    assert "Warning:" not in capsys.readouterr().out

    missing = tmp_path / "missing.env"
    monkeypatch.setattr(
        checker.sys, "argv", ["enforce_secret_strength.py", str(missing)]
    )
    assert checker.main() == 0
    assert (
        f"Warning: requested file {missing} does not exist" in capsys.readouterr().out
    )


def test_template_symlink_cannot_exempt_operational_file(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    root = tmp_path
    operational_env = root / ".env"
    placeholder = "_".join(("CHANGE", "ME"))
    operational_env.write_text(
        f"{FIELD_NAME}={placeholder}\n",
        encoding="utf-8",
    )
    template = root / ".env.example"
    template.symlink_to(operational_env)

    monkeypatch.setattr(checker, "ROOT", root)

    assert checker._check_lines(operational_env) == [
        f"{operational_env}:{FIELD_NAME} uses a weak value"
    ]


def test_symlinked_parent_cannot_alias_repository_template(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    root = tmp_path / "repo"
    root.mkdir()
    template = root / ".env.example"
    placeholder = "_".join(("CHANGE", "ME"))
    template.write_text(
        f"{FIELD_NAME}={placeholder}\n",
        encoding="utf-8",
    )
    alias = tmp_path / "repo-alias"
    alias.symlink_to(root, target_is_directory=True)
    alias_template = alias / ".env.example"

    monkeypatch.setattr(checker, "ROOT", root)
    monkeypatch.setattr(checker, "TARGET_FILES", [])
    monkeypatch.setattr(
        checker.sys, "argv", ["enforce_secret_strength.py", str(alias_template)]
    )

    assert checker.main() == 1
    assert f"{alias_template}:{FIELD_NAME} uses a weak value" in capsys.readouterr().out


@pytest.mark.parametrize(
    "operator_and_default",
    [
        ":-short",
        ":=short",
        ":-change" + "me",
        "-short",
        "=short",
    ],
)
def test_check_lines_rejects_weak_variable_expansion_defaults(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    operator_and_default: str,
) -> None:
    operational_env = tmp_path / ".env"
    expansion = "$" + "{VAR" + operator_and_default + "}"
    operational_env.write_text(f"{FIELD_NAME}={expansion}\n", encoding="utf-8")

    monkeypatch.setattr(checker, "ROOT", tmp_path)

    assert checker._check_lines(operational_env) == [
        f"{operational_env}:{FIELD_NAME} uses a weak value"
    ]


@pytest.mark.parametrize(
    "raw_value",
    [
        "abc # padding text that pushes length over twenty four",
        '"abc" # padding text that pushes length over twenty four',
    ],
)
def test_check_lines_ignores_inline_comments_when_measuring_value_strength(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    raw_value: str,
) -> None:
    operational_env = tmp_path / ".env"
    operational_env.write_text(f"{FIELD_NAME}={raw_value}\n", encoding="utf-8")

    monkeypatch.setattr(checker, "ROOT", tmp_path)

    assert checker._check_lines(operational_env) == [
        f"{operational_env}:{FIELD_NAME} uses a weak value"
    ]


def test_check_lines_allows_empty_default_required_message_and_quoted_hash(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    operational_env = tmp_path / ".env"
    empty_default = "$" + "{VAR:-}"
    required_error = "$" + "{VAR:?short}"
    strong_quoted_with_hash = (
        f'"{secrets.token_urlsafe(16)}#{secrets.token_urlsafe(16)}"'
    )
    operational_env.write_text(
        f"{FIELD_NAME}={empty_default}\n"
        f"{FIELD_NAME}={required_error}\n"
        f"{FIELD_NAME}={strong_quoted_with_hash}\n",
        encoding="utf-8",
    )

    monkeypatch.setattr(checker, "ROOT", tmp_path)

    assert checker._check_lines(operational_env) == []


def test_check_lines_handles_escaped_double_quotes_and_single_quotes(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    strong_escaped_double = (
        f'"{secrets.token_urlsafe(16)}\\"#{secrets.token_urlsafe(16)}"'
    )
    strong_single_with_hash = (
        f"'{secrets.token_urlsafe(16)}#{secrets.token_urlsafe(16)}'"
    )
    allowed_env = tmp_path / ".env"
    allowed_env.write_text(
        f"{FIELD_NAME}={strong_escaped_double}\n"
        f"{FIELD_NAME}={strong_single_with_hash}\n",
        encoding="utf-8",
    )

    monkeypatch.setattr(checker, "ROOT", tmp_path)
    assert checker._check_lines(allowed_env) == []

    weak_single_with_comment = tmp_path / "single.env"
    weak_single_with_comment.write_text(
        f"{FIELD_NAME}='abc' # padding text that pushes length over twenty four\n",
        encoding="utf-8",
    )
    assert checker._check_lines(weak_single_with_comment) == [
        f"{weak_single_with_comment}:{FIELD_NAME} uses a weak value"
    ]

    weak_escaped_with_comment = tmp_path / "escaped.env"
    weak_escaped_with_comment.write_text(
        f'{FIELD_NAME}="a\\"b" # padding text that pushes length over twenty four\n',
        encoding="utf-8",
    )
    assert checker._check_lines(weak_escaped_with_comment) == [
        f"{weak_escaped_with_comment}:{FIELD_NAME} uses a weak value"
    ]


@pytest.mark.parametrize(
    "expression",
    [
        "$" + "{VAR:-short}" + "$" + "{OTHER:-long}",
        "$" + "{VAR:-{short}",
        "$" + "{123:-short}",
    ],
)
def test_check_lines_leaves_malformed_or_compound_expansions_unwrapped(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    expression: str,
) -> None:
    operational_env = tmp_path / ".env"
    operational_env.write_text(f"{FIELD_NAME}={expression}\n", encoding="utf-8")

    monkeypatch.setattr(checker, "ROOT", tmp_path)

    assert checker._extract_expansion_default(expression) is None
    assert checker._check_lines(operational_env) == []


@pytest.mark.parametrize(
    "default_value",
    [
        "#",
        " # abc",
        "short#123",
        "short # padding text that pushes length over twenty four",
    ],
)
def test_check_lines_rejects_hash_inside_weak_expansion_defaults(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    default_value: str,
) -> None:
    operational_env = tmp_path / ".env"
    expansion = "$" + "{VAR:-" + default_value + "}"
    operational_env.write_text(f"{FIELD_NAME}={expansion}\n", encoding="utf-8")

    monkeypatch.setattr(checker, "ROOT", tmp_path)

    assert checker._check_lines(operational_env) == [
        f"{operational_env}:{FIELD_NAME} uses a weak value"
    ]


def test_check_lines_allows_strong_unquoted_secret_with_embedded_hash(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    operational_env = tmp_path / ".env"
    strong_unquoted = f"{secrets.token_urlsafe(16)}#xyz"
    operational_env.write_text(
        f"{FIELD_NAME}={strong_unquoted}\n{FIELD_NAME}= # comment\n",
        encoding="utf-8",
    )

    monkeypatch.setattr(checker, "ROOT", tmp_path)

    assert checker._check_lines(operational_env) == []

    trailing_comment = tmp_path / "comment.env"
    expansion = "$" + "{VAR:-short} # trailing comment text"
    trailing_comment.write_text(f"{FIELD_NAME}={expansion}\n", encoding="utf-8")
    assert checker._check_lines(trailing_comment) == [
        f"{trailing_comment}:{FIELD_NAME} uses a weak value"
    ]


@pytest.mark.parametrize(
    ("key_name", "raw_value"),
    [
        ("SECRET_" + "KEY", "#abc"),
        ("SECRET_" + "KEY", "#change" + "me"),
        (FIELD_NAME, "# comment"),
    ],
)
def test_check_lines_rejects_unspaced_leading_hash_in_env_values(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    key_name: str,
    raw_value: str,
) -> None:
    operational_env = tmp_path / ".env"
    operational_env.write_text(f"{key_name}={raw_value}\n", encoding="utf-8")

    monkeypatch.setattr(checker, "ROOT", tmp_path)

    assert checker._check_lines(operational_env) == [
        f"{operational_env}:{key_name} uses a weak value"
    ]


def test_check_lines_allows_whitespace_separated_leading_comment(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    operational_env = tmp_path / ".env"
    operational_env.write_text(f"{FIELD_NAME}= # comment\n", encoding="utf-8")

    compose = tmp_path / "docker-compose.yml"
    compose.write_text(
        f"services:\n  sample:\n    environment:\n      {FIELD_NAME}: # comment\n",
        encoding="utf-8",
    )

    monkeypatch.setattr(checker, "ROOT", tmp_path)

    assert checker._check_lines(operational_env) == []
    assert checker._check_lines(compose) == []


def test_pre_commit_enforce_secret_strength_passes_all_tracked_files() -> None:
    root = Path(__file__).resolve().parents[1]
    config = yaml.safe_load((root / ".pre-commit-config.yaml").read_text("utf-8"))
    hooks = [
        hook
        for repo in config["repos"]
        for hook in repo["hooks"]
        if hook.get("id") == "enforce-secret-strength"
    ]
    assert len(hooks) == 1
    files_re = re.compile(hooks[0]["files"])
    exclude_re = re.compile(hooks[0]["exclude"])
    git = shutil.which("git")
    assert git is not None

    async def _list_tracked() -> list[str]:
        process = await asyncio.create_subprocess_exec(
            git,
            "ls-files",
            cwd=root,
            stdin=asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        stdout, _ = await asyncio.wait_for(process.communicate(), timeout=30)
        assert process.returncode == 0
        return stdout.decode("utf-8").splitlines()

    tracked = asyncio.run(_list_tracked())
    matched = [
        root / rel
        for rel in tracked
        if files_re.search(rel) and not exclude_re.search(rel)
    ]
    assert matched
    failures = [issue for path in matched for issue in checker._check_lines(path)]
    assert failures == []
