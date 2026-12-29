"""Shared comment-stripping helpers for source contract tests."""

from __future__ import annotations

import re

_HASH_COMMENT_PREFIXES = frozenset(";&|()")
_JS_REGEX_PREFIXES = frozenset("=(,:;[!&|?{};\n")


def _strip_hash_comment_line(line: str) -> str:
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
        if (
            char == "#"
            and not in_single
            and not in_double
            and (
                index == 0
                or line[index - 1].isspace()
                or line[index - 1] in _HASH_COMMENT_PREFIXES
            )
        ):
            return line[:index]
    return line


def strip_hash_comments(source: str, *, keep_shebang: bool = False) -> str:
    """Remove # comments outside single/double quotes and drop blank lines."""
    active: list[str] = []
    for index, line in enumerate(source.splitlines()):
        if keep_shebang and index == 0 and line.startswith("#!"):
            active.append(line)
            continue
        cleaned = _strip_hash_comment_line(line)
        if cleaned.strip():
            active.append(cleaned)
    return "\n".join(active)


def strip_powershell_comments(source: str) -> str:
    """Remove PowerShell <# #> block comments and # line comments outside quotes."""
    without_blocks = re.sub(r"<#.*?#>", "", source, flags=re.DOTALL)
    active_lines: list[str] = []
    for line in without_blocks.splitlines():
        in_quote: str | None = None
        index = 0
        while index < len(line):
            char = line[index]
            if in_quote is None:
                if char == "#":
                    line = line[:index]
                    break
                if char in ("'", '"'):
                    in_quote = char
            elif char == in_quote:
                if in_quote == "'" and index + 1 < len(line) and line[index + 1] == "'":
                    index += 1
                else:
                    in_quote = None
            elif in_quote == '"' and char == "`":
                index += 1
            index += 1
        if line.strip():
            active_lines.append(line)
    return "\n".join(active_lines)


def strip_js_comments(source: str, *, raw_backticks: bool = False) -> str:
    """Remove // and /* */ comments outside strings, backticks, and JS regexes."""
    result: list[str] = []
    index = 0
    length = len(source)
    in_string: str | None = None
    in_regex = False
    in_char_class = False
    escaped = False
    prev_non_space = ""

    while index < length:
        char = source[index]
        next_char = source[index + 1] if index + 1 < length else ""

        if in_string is not None:
            result.append(char)
            if escaped:
                escaped = False
            elif char == "\\" and not (raw_backticks and in_string == "`"):
                escaped = True
            elif char == in_string:
                in_string = None
                prev_non_space = char
            index += 1
            continue

        if in_regex:
            result.append(char)
            if escaped:
                escaped = False
            elif char == "\\":
                escaped = True
            elif char == "[":
                in_char_class = True
            elif char == "]" and in_char_class:
                in_char_class = False
            elif char == "/" and not in_char_class:
                in_regex = False
                prev_non_space = "/"
            index += 1
            continue

        if char == "/" and next_char == "/":
            newline = source.find("\n", index + 2)
            if newline == -1:
                break
            result.append("\n")
            prev_non_space = "\n"
            index = newline + 1
            continue

        if char == "/" and next_char == "*":
            end = source.find("*/", index + 2)
            if end == -1:
                break
            comment = source[index : end + 2]
            newlines = comment.count("\n")
            result.append("\n" * newlines if newlines else " ")
            index = end + 2
            continue

        if char in {"'", '"', "`"}:
            in_string = char
            result.append(char)
            index += 1
            continue

        if (
            not raw_backticks
            and char == "/"
            and (not prev_non_space or prev_non_space in _JS_REGEX_PREFIXES)
        ):
            in_regex = True
            in_char_class = False
            result.append(char)
            index += 1
            continue

        result.append(char)
        if not char.isspace():
            prev_non_space = char
        elif char == "\n":
            prev_non_space = "\n"
        index += 1

    return "".join(result)
