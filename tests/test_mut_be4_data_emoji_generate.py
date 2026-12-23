"""Mutation tests for app.data.emoji.generate."""

from __future__ import annotations

import sys
from hashlib import sha256
from pathlib import Path

import pytest

from app.data.emoji import generate as emoji_generate


def test_parse_emoji_test_checks_exact_errors_and_codepoint_bounds() -> None:
    with pytest.raises(ValueError) as version_exc:
        emoji_generate.parse_emoji_test("# Version: 17.0\n1F44D; fully-qualified # ok")
    assert str(version_exc.value) == "Unicode emoji data version mismatch"

    with pytest.raises(ValueError) as empty_exc:
        emoji_generate.parse_emoji_test("# Version: 18.0\n1F3FD; component # tone")
    assert str(empty_exc.value) == "Unicode emoji data contains no qualified sequences"

    accepted = emoji_generate.parse_emoji_test(
        "\n".join(
            [
                "# Version: 18.0",
                "10FFFF; fully-qualified # max-scalar",
                "E000; fully-qualified # after-surrogates",
            ]
        )
    )
    assert accepted == ["10FFFF", "E000"]

    for invalid_hex in ("110000", "DFFF"):
        with pytest.raises(ValueError) as invalid_exc:
            emoji_generate.parse_emoji_test(
                f"# Version: 18.0\n{invalid_hex}; fully-qualified # bad"
            )
        assert (
            str(invalid_exc.value)
            == "Unicode emoji data contains an invalid code point"
        )


def test_generate_file_exact_checksum_error_and_nested_parent_creation(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    fixture = b"# Version: 18.0\n1F44D; fully-qualified # ok\n"
    source_path = tmp_path / "emoji-test.txt"
    source_path.write_bytes(fixture)
    nested_output = tmp_path / "nested" / "dir" / "qualified.txt"

    monkeypatch.setattr(emoji_generate, "SOURCE_SHA256", "0" * 64)
    with pytest.raises(ValueError) as checksum_exc:
        emoji_generate.generate_file(source_path, nested_output)
    assert str(checksum_exc.value) == "Unicode emoji source checksum mismatch"
    assert not nested_output.exists()

    monkeypatch.setattr(emoji_generate, "SOURCE_SHA256", sha256(fixture).hexdigest())
    emoji_generate.generate_file(source_path, nested_output)
    assert nested_output.read_bytes() == b"1F44D\n"


def test_main_help_documents_source_and_output_arguments(
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    monkeypatch.setattr(sys, "argv", ["generate.py", "--help"])
    # argparse takes colour and line width from the environment; PYTHON_COLORS
    # outranks NO_COLOR and FORCE_COLOR.
    monkeypatch.setenv("PYTHON_COLORS", "0")
    monkeypatch.setenv("COLUMNS", "80")
    with pytest.raises(SystemExit) as exit_info:
        emoji_generate.main()

    assert exit_info.value.code == 0
    stdout = capsys.readouterr().out
    assert stdout == (
        "usage: generate.py [-h] source output\n"
        "\n"
        "positional arguments:\n"
        "  source      verified upstream emoji-test.txt\n"
        "  output      generated membership data path\n"
        "\n"
        "options:\n"
        "  -h, --help  show this help message and exit\n"
    )
