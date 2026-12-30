"""Shared comment-stripping helpers for source contract tests."""

from __future__ import annotations

import re
from collections import deque

_HEREDOC_TAIL_RE = re.compile(
    r"(-?)[ \t]*(?:'([^']+)'|\"([^\"]+)\"|\\?([A-Za-z_][A-Za-z0-9_.-]*))"
)
_ARITH_PREFIX_CHARS = " \t;|&({"
_ARITH_KEYWORDS = frozenset({"if", "elif", "while", "until", "then", "do", "else"})
_HASH_COMMENT_PREFIXES = frozenset(";|()")
_PS_COMMENT_PREFIXES = frozenset(";{}()|,")
_JS_REGEX_PREFIXES = frozenset("=(,:;[!&|?{};\n")
_JS_REGEX_KEYWORDS = frozenset(
    {
        "return",
        "case",
        "throw",
        "typeof",
        "void",
        "delete",
        "in",
        "instanceof",
        "new",
        "of",
        "await",
        "yield",
        "else",
        "do",
    }
)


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


def _starts_shell_arithmetic(line: str, index: int) -> bool:
    if index == 0 or line[index - 1] in _ARITH_PREFIX_CHARS:
        return True
    for keyword in _ARITH_KEYWORDS:
        start = index - len(keyword)
        if start < 0 or line[start:index] != keyword:
            continue
        if start == 0 or line[start - 1] in _ARITH_PREFIX_CHARS:
            return True
    return False


def _extract_shell_heredocs(line: str) -> list[tuple[str, bool]]:
    heredocs: list[tuple[str, bool]] = []
    in_single = False
    in_double = False
    escaped = False
    arith_frames: list[int] = []
    index = 0
    length = len(line)
    while index < length:
        char = line[index]
        if escaped:
            escaped = False
            index += 1
            continue
        if char == "\\" and not in_single:
            escaped = True
            index += 1
            continue
        if char == "'" and not in_double:
            in_single = not in_single
            index += 1
            continue
        if char == '"' and not in_single:
            in_double = not in_double
            index += 1
            continue
        if not in_single and not in_double:
            if line[index : index + 3] == "$((":
                arith_frames.append(0)
                index += 3
                continue
            if arith_frames:
                if char == "(":
                    arith_frames[-1] += 1
                    index += 1
                    continue
                if arith_frames[-1] == 0 and line[index : index + 2] == "))":
                    arith_frames.pop()
                    index += 2
                    continue
                if char == ")":
                    if arith_frames[-1] > 0:
                        arith_frames[-1] -= 1
                    else:
                        arith_frames.pop()
                    index += 1
                    continue
                index += 1
                continue
            if line[index : index + 2] == "((" and _starts_shell_arithmetic(
                line, index
            ):
                arith_frames.append(0)
                index += 2
                continue
            if (
                line[index : index + 2] == "<<"
                and (index == 0 or line[index - 1] != "<")
                and (index + 2 >= length or line[index + 2] != "<")
            ):
                match = _HEREDOC_TAIL_RE.match(line, index + 2)
                if match is not None:
                    delimiter = match.group(2) or match.group(3) or match.group(4)
                    heredocs.append((delimiter, bool(match.group(1))))
                    index = match.end()
                    continue
        index += 1
    return heredocs


def strip_hash_comments(source: str, *, keep_shebang: bool = False) -> str:
    """Remove # comments outside quotes and shell heredocs, dropping blank lines."""
    active: list[str] = []
    pending_heredocs: deque[tuple[str, bool, int]] = deque()
    for index, line in enumerate(source.splitlines()):
        if pending_heredocs:
            delimiter, strip_tabs, opener_indent = pending_heredocs[0]
            # A YAML block indents the whole script, the terminator included: it
            # may sit as deep as the line that opened the here-document, no deeper.
            candidate = line.lstrip(" ")
            if len(line) - len(candidate) > opener_indent:
                candidate = line
            if strip_tabs:
                candidate = candidate.lstrip("\t")
            if line.strip():
                active.append(line)
            if candidate == delimiter:
                pending_heredocs.popleft()
            continue
        if keep_shebang and index == 0 and line.startswith("#!"):
            active.append(line)
            continue
        cleaned = _strip_hash_comment_line(line)
        indent = len(cleaned) - len(cleaned.lstrip(" "))
        pending_heredocs.extend(
            (delimiter, strip_tabs, indent)
            for delimiter, strip_tabs in _extract_shell_heredocs(cleaned)
        )
        if cleaned.strip():
            active.append(cleaned)
    return "\n".join(active)


def strip_powershell_comments(source: str) -> str:
    """Remove PowerShell <# #> and # comments outside quotes and here-strings."""
    # A byte order mark would hide a comment that opens the file.
    source = source.removeprefix("\ufeff")
    result: list[str] = []
    index = 0
    length = len(source)
    in_quote: str | None = None
    in_here_string: str | None = None

    while index < length:
        char = source[index]
        next_char = source[index + 1] if index + 1 < length else ""
        at_line_start = index == 0 or source[index - 1] == "\n"

        if in_here_string is not None:
            if at_line_start and source[index : index + 2] == f"{in_here_string}@":
                result.append(f"{in_here_string}@")
                in_here_string = None
                index += 2
                continue
            newline = source.find("\n", index)
            if newline == -1:
                result.append(source[index:])
                break
            result.append(source[index : newline + 1])
            index = newline + 1
            continue

        if in_quote is not None:
            if in_quote == '"' and char == "`":
                step = 2 if index + 1 < length else 1
                result.append(source[index : index + step])
                index += step
                continue
            if char == in_quote:
                if next_char == in_quote:
                    result.append(source[index : index + 2])
                    index += 2
                    continue
                result.append(char)
                in_quote = None
                index += 1
                continue
            result.append(char)
            index += 1
            continue

        if char == "@" and next_char in ("'", '"'):
            if index + 2 < length and source[index + 2] == "\n":
                result.append(source[index : index + 3])
                in_here_string = next_char
                index += 3
                continue
            if source[index + 2 : index + 4] == "\r\n":
                result.append(source[index : index + 4])
                in_here_string = next_char
                index += 4
                continue

        if char == "`":
            step = 2 if index + 1 < length else 1
            result.append(source[index : index + step])
            index += step
            continue

        if char == "<" and next_char == "#":
            end = source.find("#>", index + 2)
            if end == -1:
                break
            newlines = source[index : end + 2].count("\n")
            result.append("\n" * newlines if newlines else " ")
            index = end + 2
            continue

        if char == "#":
            prev_emitted = result[-1][-1] if result else ""
            at_emitted_line_start = not result or prev_emitted == "\n"
            if (
                at_emitted_line_start
                or prev_emitted.isspace()
                or prev_emitted in _PS_COMMENT_PREFIXES
            ):
                newline = source.find("\n", index + 1)
                if newline == -1:
                    break
                result.append("\n")
                index = newline + 1
                continue

        if char in ("'", '"'):
            in_quote = char
        result.append(char)
        index += 1

    return "\n".join(line for line in "".join(result).splitlines() if line.strip())


def _is_js_ident_char(char: str) -> bool:
    return char.isalnum() or char in {"_", "$"}


def strip_js_comments(source: str, *, raw_backticks: bool = False) -> str:
    """Remove // and /* */ comments outside strings, templates, and JS regexes."""
    result: list[str] = []
    index = 0
    length = len(source)
    in_string: str | None = None
    in_regex = False
    in_char_class = False
    escaped = False
    prev_non_space = ""
    prev_word = ""
    word_chars: list[str] = []
    word_is_property = False
    template_brace_depths: list[int] = []

    def _flush_word() -> None:
        nonlocal prev_word, word_is_property
        if word_chars:
            prev_word = "" if word_is_property else "".join(word_chars)
            word_chars.clear()
            word_is_property = False

    while index < length:
        char = source[index]
        next_char = source[index + 1] if index + 1 < length else ""

        if in_string is not None:
            result.append(char)
            if escaped:
                escaped = False
            elif char == "\\" and not (raw_backticks and in_string == "`"):
                escaped = True
            elif (
                in_string == "`"
                and not raw_backticks
                and char == "$"
                and next_char == "{"
            ):
                result.append("{")
                template_brace_depths.append(0)
                in_string = None
                prev_non_space = "{"
                prev_word = ""
                index += 2
                continue
            elif char == in_string:
                in_string = None
                prev_non_space = char
                prev_word = ""
            index += 1
            continue

        if in_regex:
            result.append(char)
            if char == "\n":
                in_regex = False
                in_char_class = False
                escaped = False
                prev_non_space = "\n"
                prev_word = ""
            elif escaped:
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
                prev_word = ""
            index += 1
            continue

        if _is_js_ident_char(char):
            if not word_chars:
                word_is_property = prev_non_space == "."
            word_chars.append(char)
            result.append(char)
            prev_non_space = char
            index += 1
            continue

        _flush_word()

        if char == "/" and next_char == "/":
            newline = source.find("\n", index + 2)
            if newline == -1:
                break
            result.append("\n")
            prev_non_space = "\n"
            prev_word = ""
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
            prev_word = ""
            result.append(char)
            index += 1
            continue

        if (
            not raw_backticks
            and char == "/"
            and (
                not prev_non_space
                or prev_non_space in _JS_REGEX_PREFIXES
                or prev_word in _JS_REGEX_KEYWORDS
            )
        ):
            in_regex = True
            in_char_class = False
            prev_word = ""
            result.append(char)
            index += 1
            continue

        if char == "{" and template_brace_depths:
            template_brace_depths[-1] += 1
        elif char == "}" and template_brace_depths:
            if template_brace_depths[-1] == 0:
                template_brace_depths.pop()
                in_string = "`"
                escaped = False
                result.append(char)
                index += 1
                continue
            template_brace_depths[-1] -= 1

        result.append(char)
        if char == "\n":
            prev_non_space = "\n"
            prev_word = ""
        elif not char.isspace():
            prev_non_space = char
            prev_word = ""
        index += 1

    return "".join(result)
