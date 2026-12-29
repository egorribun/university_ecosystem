"""Tests for shared comment-stripping helpers."""

from __future__ import annotations

from tests.helpers.comment_stripping import (
    strip_hash_comments,
    strip_js_comments,
    strip_powershell_comments,
)


def _active_lines(source: str) -> list[str]:
    return [line.rstrip() for line in source.splitlines()]


def test_strip_hash_comments_preserves_caddyfile_character_class() -> None:
    source = (
        "@strip_query path_regexp [^&#%]+\n"
        "# full line comment\n"
        "respond 200 # trailing comment\n"
    )
    result = strip_hash_comments(source)
    assert _active_lines(result) == [
        "@strip_query path_regexp [^&#%]+",
        "respond 200",
    ]


def test_strip_hash_comments_strips_after_shell_separators_not_ampersand() -> None:
    source = (
        "@strip_query path_regexp [^&#%]+\n"
        "echo ok;# comment\n"
        "(true)# comment\n"
        "cmd|# comment\n"
        "echo open(# comment\n"
    )
    result = strip_hash_comments(source)
    assert _active_lines(result) == [
        "@strip_query path_regexp [^&#%]+",
        "echo ok;",
        "(true)",
        "cmd|",
        "echo open(",
    ]


def test_strip_hash_comments_ignores_arithmetic_bit_shifts() -> None:
    source = (
        "val=$((1 << FLAG))\n"
        "# real comment after expansion\n"
        "(( x = 1 << FLAG ))\n"
        "# real comment after arithmetic\n"
        "echo done\n"
    )
    result = strip_hash_comments(source)
    assert _active_lines(result) == [
        "val=$((1 << FLAG))",
        "(( x = 1 << FLAG ))",
        "echo done",
    ]


def test_strip_hash_comments_preserves_hash_inside_shell_heredocs() -> None:
    source = (
        "cat <<'EOF' > out.txt\n"
        "# not a shell comment\n"
        "key=value # literal data\n"
        "EOF\n"
        "cat <<-END\n"
        "\t# indented heredoc data\n"
        "\tEND\n"
        "echo done # trailing comment\n"
    )
    result = strip_hash_comments(source)
    assert _active_lines(result) == [
        "cat <<'EOF' > out.txt",
        "# not a shell comment",
        "key=value # literal data",
        "EOF",
        "cat <<-END",
        "\t# indented heredoc data",
        "\tEND",
        "echo done",
    ]


def test_strip_powershell_comments_preserves_block_markers_in_quotes() -> None:
    source = (
        'Write-Host "<# keep double #>"\n'
        "Write-Host '<# keep single #>'\n"
        "<# remove block comment #>\n"
        "Write-Host ok\n"
    )
    result = strip_powershell_comments(source)
    assert _active_lines(result) == [
        'Write-Host "<# keep double #>"',
        "Write-Host '<# keep single #>'",
        "Write-Host ok",
    ]


def test_strip_powershell_comments_requires_word_boundary_for_hash() -> None:
    source = "Write-Host foo#bar # remove comment\nWrite-Host C#\n# full line comment\n"
    result = strip_powershell_comments(source)
    assert _active_lines(result) == [
        "Write-Host foo#bar",
        "Write-Host C#",
    ]


def test_strip_powershell_comments_strips_after_pipe_and_comma() -> None:
    source = (
        "Get-Item .|# pipe comment\n"
        "Write-Output a,# comma comment\n"
        "Write-Host foo#bar\n"
    )
    result = strip_powershell_comments(source)
    assert _active_lines(result) == [
        "Get-Item .|",
        "Write-Output a,",
        "Write-Host foo#bar",
    ]


def test_strip_powershell_comments_preserves_here_strings() -> None:
    source = (
        "$single = @'\n"
        "# keep single here-string\n"
        "<# keep block inside single #>\n"
        "'@\n"
        '$double = @"\n'
        "# keep double here-string\n"
        "<# keep block inside double #>\n"
        '"@\n'
        "Write-Host after # remove comment\n"
    )
    result = strip_powershell_comments(source)
    assert _active_lines(result) == [
        "$single = @'",
        "# keep single here-string",
        "<# keep block inside single #>",
        "'@",
        '$double = @"',
        "# keep double here-string",
        "<# keep block inside double #>",
        '"@',
        "Write-Host after",
    ]


def test_strip_js_comments_stops_regex_state_at_newline() -> None:
    source = (
        'const ratio = total\n  / count\nconst msg = "ok" // remove trailing comment\n'
    )
    result = strip_js_comments(source)
    assert _active_lines(result) == [
        "const ratio = total",
        "  / count",
        'const msg = "ok"',
    ]


def test_strip_js_comments_recognizes_regex_after_keyword() -> None:
    source = (
        "function check(value) {\n"
        "  return /[/*]/.test(value) // remove trailing comment\n"
        "}\n"
        "function matchSlashes(value) {\n"
        "  return /foo[//]bar/.test(value) // remove trailing comment\n"
        "}\n"
    )
    result = strip_js_comments(source)
    assert _active_lines(result) == [
        "function check(value) {",
        "  return /[/*]/.test(value)",
        "}",
        "function matchSlashes(value) {",
        "  return /foo[//]bar/.test(value)",
        "}",
    ]


def test_strip_js_comments_handles_nested_template_expressions() -> None:
    source = (
        "const msg = `outer ${/* drop */`inner // keep`} tail` // drop outer\n"
        "const nested = `a ${({ k: `b // keep` }).k/* drop */} c` // drop end\n"
    )
    result = strip_js_comments(source)
    assert "drop" not in result
    lines = _active_lines(result)
    assert len(lines) == 2
    assert "`inner // keep`} tail`" in lines[0]
    assert "({ k: `b // keep` }).k" in lines[1]
    assert "} c`" in lines[1]


def test_strip_hash_comments_handles_nested_parens_in_arithmetic() -> None:
    nested_cmd = "(( (a + (b)) + (1 << FLAG) ))\n# comment"
    assert _active_lines(strip_hash_comments(nested_cmd)) == [
        "(( (a + (b)) + (1 << FLAG) ))",
    ]
    before_heredoc = "((a + (b))) && cat <<'EOF'\n# data\nEOF"
    assert _active_lines(strip_hash_comments(before_heredoc)) == [
        "((a + (b))) && cat <<'EOF'",
        "# data",
        "EOF",
    ]
    nested_exp = "$(( (1 + (2)) + (1 << FLAG) ))\n# comment"
    assert _active_lines(strip_hash_comments(nested_exp)) == [
        "$(( (1 + (2)) + (1 << FLAG) ))",
    ]


def test_strip_hash_comments_handles_subshell_before_heredoc() -> None:
    source = "((echo a); echo b) && cat <<'EOF'\n# data\nEOF"
    assert _active_lines(strip_hash_comments(source)) == [
        "((echo a); echo b) && cat <<'EOF'",
        "# data",
        "EOF",
    ]


def test_strip_hash_comments_ignores_adjacent_arithmetic() -> None:
    keyword_adjacent = "if((1<<FLAG)); then echo hi; fi\n# comment"
    assert _active_lines(strip_hash_comments(keyword_adjacent)) == [
        "if((1<<FLAG)); then echo hi; fi",
    ]
    brace_adjacent = "{((1<<FLAG));}\n# comment"
    assert _active_lines(strip_hash_comments(brace_adjacent)) == [
        "{((1<<FLAG));}",
    ]


def test_strip_powershell_comments_respects_outside_quote_backticks() -> None:
    escaped_quote = 'Write-Host `"literal\n# real comment'
    assert _active_lines(strip_powershell_comments(escaped_quote)) == [
        'Write-Host `"literal',
    ]
    escaped_block = "Write-Host `<# literal\n# real comment"
    assert _active_lines(strip_powershell_comments(escaped_block)) == [
        "Write-Host `<# literal",
    ]
    trailing_backtick = "Write-Host end`"
    assert _active_lines(strip_powershell_comments(trailing_backtick)) == [
        "Write-Host end`",
    ]


def test_strip_powershell_comments_separates_tokens_on_inline_block() -> None:
    assert _active_lines(strip_powershell_comments("Get-Item<#c#>-Path .")) == [
        "Get-Item -Path .",
    ]
    assert _active_lines(strip_powershell_comments("Write-Host ok<#c#># comment")) == [
        "Write-Host ok",
    ]


def test_strip_hash_comments_ends_a_heredoc_inside_an_indented_yaml_block() -> None:
    source = (
        "      - run: |\n"
        "          python - <<'PY'\n"
        "          # data of the script\n"
        "              PY\n"
        "          # still data\n"
        "          PY\n"
        "          # disabled step\n"
        "          if true; then\n"
        "            cat <<EOF\n"
        "          # data of the nested script\n"
        "          EOF\n"
        "          fi # trailing comment\n"
    )
    assert _active_lines(strip_hash_comments(source)) == [
        "      - run: |",
        "          python - <<'PY'",
        "          # data of the script",
        "              PY",
        "          # still data",
        "          PY",
        "          if true; then",
        "            cat <<EOF",
        "          # data of the nested script",
        "          EOF",
        "          fi",
    ]


def test_strip_powershell_comments_strips_a_comment_after_a_byte_order_mark() -> None:
    source = "\ufeff# first line comment\nWrite-Host ok\n"
    assert _active_lines(strip_powershell_comments(source)) == ["Write-Host ok"]
