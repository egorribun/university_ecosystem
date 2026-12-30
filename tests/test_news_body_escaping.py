"""News bodies are stored as typed, without losing the sanitizer's protection."""

from __future__ import annotations

import html
import importlib.util
import json
import re
from collections.abc import Callable
from html.entities import html5
from pathlib import Path
from types import ModuleType, SimpleNamespace
from typing import Any

import nh3
import pytest
from hypothesis import assume, given, settings
from hypothesis import strategies as st

from app.schemas.news import NewsCreate, NewsUpdate
from app.services.notification_templates import _clean_text as template_clean_text
from app.services.notifications.core import _plain_text as core_plain_text
from app.utils import sanitization
from app.utils.edit_version import edit_needs_write, edit_version
from app.utils.sanitization import sanitize_rich_text
from tests.test_bound_text_columns_migration import _statements

ROOT = Path(__file__).resolve().parents[1]
MIGRATION_PATH = (
    ROOT / "alembic" / "versions" / "202612220005_store_news_bodies_unescaped.py"
)
# The frontend suite renders these exact stored values through the news renderer.
CORPUS = json.loads(
    (ROOT / "frontend/src/components/news/__tests__/storedNewsBodies.json").read_text(
        encoding="utf-8"
    )
)


def _nh3_once(source: str) -> str:
    """The write path of earlier releases: the serialized nh3 output."""
    return nh3.clean(
        source,
        tags=set(sanitization.ALLOWED_RICH_TEXT_TAGS),
        attributes=sanitization._RICH_TEXT_ATTRIBUTES,
        url_schemes=sanitization._SAFE_URL_SCHEMES,
        strip_comments=True,
        link_rel="noopener noreferrer",
    )


def _document(value: str) -> str:
    """The canonical serialization of the document ``value`` parses to."""
    for _ in range(sanitization._MAX_CLEAN_PASSES):
        value = sanitization._clean_rich_text(value)
    return value


def _with_reference_angles(typed: str) -> str:
    """``typed`` with each "<" that may not stay the character as a reference."""
    value = sanitization._CONTROL_AND_BOM.sub(
        "", typed.replace(sanitization._TEXT_MARK, "")
    )
    angles = sanitization._text_angles(value)
    return sanitization._replace_angles(
        value, {position: "&lt;" for position, acts in angles.items() if acts}
    )


def _migration() -> ModuleType:
    spec = importlib.util.spec_from_file_location("news_repair", MIGRATION_PATH)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


@pytest.mark.parametrize(
    ("typed", "stored"),
    [
        ("Q&A: fish & chips", "Q&A: fish & chips"),
        ("> quoted", "> quoted"),
        ("a -> b, 2 < 3, I <3 it", "a -> b, 2 < 3, I <3 it"),
        ("trailing <", "trailing <"),
        ("10\u00a0km", "10\u00a0km"),
        ("10&nbsp;km", "10\u00a0km"),
        ("<b>bold</b> & more", "<b>bold</b> & more"),
        ("R&amp;D", "R&D"),
        ("&amp;lt;", "&amp;lt;"),
        ("&amp;#60;", "&amp;#60;"),
        ("&amp;notit", "&amp;notit"),
        ("&lt;script&gt;", "&lt;script>"),
        ("&lt;/p>", "&lt;/p>"),
        ("&lt;!-- &lt;?x", "&lt;!-- &lt;?x"),
        ("<\x00b>x", "<b>x</b>"),
        ("a\ufeffb\x07c\td\ne", "abc\td\ne"),
        ("&lt;&#xFEFF;b", "&lt;b"),
        ("", ""),
    ],
)
def test_text_is_stored_as_typed(typed: str, stored: str) -> None:
    assert sanitize_rich_text(typed) == stored
    assert sanitize_rich_text(stored) == stored


@pytest.mark.parametrize(
    ("typed", "stored"),
    [
        ("List<Class<?>> items", "List<Class> items"),
        ("Map<Key<?>, V>", "Map<Key, V>"),
        ("a<b<!c", "a<b"),
        ("<amp;<javascript:>&", "<amp;&"),
    ],
)
def test_a_name_with_markup_glued_into_it_stays_as_text(
    typed: str, stored: str
) -> None:
    assert sanitize_rich_text(typed) == stored
    assert sanitize_rich_text(stored) == stored


# A comment or a dangerous link glued into a name, as in "List<Class<?>>": the name
# is text and stays, so there the stored body does not parse like the input.
_GLUED_MARKUP = re.compile(
    r"<[^\t\n\f\r />]*<(?:!|\?|(?:javascript|data|vbscript|file):)", re.IGNORECASE
)


def test_the_schemas_store_both_languages_as_typed() -> None:
    created = NewsCreate(title="A & B", content="> A & B", content_en="C -> D")
    assert (created.content, created.content_en) == ("> A & B", "C -> D")
    updated = NewsUpdate(content="R&D", content_en="x > y")
    assert (updated.content, updated.content_en) == ("R&D", "x > y")


@pytest.mark.parametrize("case", CORPUS, ids=[case["name"] for case in CORPUS])
def test_hostile_and_ordinary_bodies_match_the_rendered_corpus(
    case: dict[str, str],
) -> None:
    stored = sanitize_rich_text(case["typed"])
    assert stored == case["stored"]
    assert sanitize_rich_text(stored) == stored
    typed = _with_reference_angles(case["typed"])
    assert _document(stored) == _document(_nh3_once(typed))


_FRAGMENTS = st.sampled_from(
    [
        "&",
        "<",
        ">",
        "/",
        "!",
        "?",
        "#",
        "x",
        "3",
        ";",
        '"',
        "'",
        "=",
        " ",
        "\n",
        "\r",
        "\x00",
        "\x01",
        "\ufeff",
        "\u00a0",
        "amp;",
        "lt;",
        "gt;",
        "copy",
        "nbsp;",
        "#60;",
        "#xFEFF;",
        "script",
        "b",
        "p",
        "pre",
        "a href=",
        "https://e.example/?q=1",
        "javascript:",
        "onerror=",
        "title=",
        "`",
        "*",
        "[",
        "](",
        ")",
    ]
)
_BODIES = st.lists(_FRAGMENTS, max_size=24).map("".join)


@settings(max_examples=600, deadline=None)
@given(_BODIES)
def test_saving_is_stable_and_parses_like_the_sanitizer_output(typed: str) -> None:
    stored = sanitize_rich_text(typed)
    assert sanitize_rich_text(stored) == stored
    assume(not _GLUED_MARKUP.search(sanitization._CONTROL_AND_BOM.sub("", typed)))
    # Nothing the parser reads differs from the escaped form, so no tag or
    # attribute appears that the allow-list did not admit. Only a "<" that must
    # stay a reference is one before the parser reads it.
    assert _document(stored) == _document(_document(_with_reference_angles(typed)))


def _repair(value: str) -> str:
    """The migration's four replacements, read from its SQL and run in Python."""
    sql = _migration()._CREATE_REPAIR
    body = sql[sql.index("body,\n") : sql.rindex("$repair$")]
    calls = re.findall(r"((?:\s*'(?:[^'])*')+),\s*('[^']*'|chr\(160\)), 'g'\)", body)
    assert len(calls) == 4
    for quoted, replacement in calls:
        pattern = "".join(re.findall(r"'([^']*)'", quoted))
        character = "\u00a0" if replacement == "chr(160)" else replacement[1:-1]
        value = re.sub(pattern, character, value)
    return value


@settings(max_examples=600, deadline=None)
@given(_BODIES)
def test_repair_of_a_stored_row_is_stable_and_keeps_its_document(typed: str) -> None:
    legacy = _nh3_once(typed)
    repaired = _repair(legacy)
    assert _repair(repaired) == repaired
    assert _document(repaired) == _document(legacy)
    saved = sanitize_rich_text(repaired)
    assert sanitize_rich_text(saved) == saved
    # An earlier release's output that the sanitizer keeps is accepted unchanged.
    if _document(legacy) == legacy:
        assert saved == repaired
    # A row the new write path stored is left alone.
    current = sanitize_rich_text(typed)
    assert _repair(current) == current


def test_repair_knows_every_reference_that_needs_no_semicolon() -> None:
    legacy = {name for name in html5 if not name.endswith(";")}
    sql = _migration()._CREATE_REPAIR
    listed = "".join(
        re.findall(
            r"'([A-Za-z0-9|]+\)*)'", sql[sql.index("|('") : sql.index("))'") + 3]
        )
    )
    assert set(listed.rstrip(")").split("|")) == legacy
    for name in legacy:
        assert html.unescape(f"&{name}x") != f"&{name}x"
        assert _repair(f"&amp;{name}x") == f"&amp;{name}x"
        assert sanitize_rich_text(f"&amp;{name}x") == f"&amp;{name}x"


def test_revision_follows_the_spotify_table_drop() -> None:
    migration = _migration()
    assert migration.revision == "202612220005"
    assert migration.down_revision == "202612220004"


def test_upgrade_repairs_outside_a_transaction_with_a_temporary_function() -> None:
    migration = _migration()
    statements = _statements(migration.upgrade)

    assert statements == [
        "COMMIT",
        "SET lock_timeout = '10s'",
        "SET statement_timeout = '15min'",
        " ".join(migration._CREATE_REPAIR.split()),
        " ".join(migration._REPAIR_ROWS.split()),
        "SET lock_timeout = DEFAULT",
        "SET statement_timeout = DEFAULT",
        "BEGIN",
    ]
    # PostgreSQL removes it with the connection of the migration.
    assert "FUNCTION pg_temp.ue_repair_news_text(" in migration._CREATE_REPAIR
    rows = " ".join(migration._REPAIR_ROWS.split())
    assert "LIMIT 500" in rows and "COMMIT; END LOOP;" in rows
    assert "row_security_active('public.news')" in rows
    assert rows.count("UPDATE") == 1
    assert "SET content = pg_temp.ue_repair_news_text(content)," in rows


def test_downgrade_changes_nothing() -> None:
    assert _statements(_migration().downgrade) == []


@pytest.mark.parametrize("clean", [core_plain_text, template_clean_text])
def test_notification_summaries_keep_comparisons_and_drop_tags(clean) -> None:
    body = 'a < b and c > d, <3 <p>text</p> <a title="x" href="/">link</a>'
    assert clean(body) == "a < b and c > d, <3 text link"


def test_cleaning_stops_after_a_bounded_number_of_passes(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    passes: list[str] = []

    def never_settles(source: str) -> str:
        passes.append(source)
        return f"{source}."

    monkeypatch.setattr(sanitization, "_clean_rich_text", never_settles)
    assert sanitize_rich_text("x") == "x" + "." * sanitization._MAX_CLEAN_PASSES
    assert len(passes) == sanitization._MAX_CLEAN_PASSES


def test_html_element_list_matches_frontend() -> None:
    source = (ROOT / "frontend/src/utils/htmlTags.ts").read_text(encoding="utf-8")
    match = re.search(
        r"export const HTML_ELEMENTS: ReadonlySet<string> = new Set\(\s*"
        r'\((.*?)\)\.split\(" "\)\s*\)',
        source,
        re.DOTALL,
    )
    assert match is not None
    frontend_names = "".join(re.findall(r'"([^"]+)"', match.group(1))).split(" ")
    assert len(frontend_names) == len(set(frontend_names))
    assert set(frontend_names) == sanitization._HTML_ELEMENTS


def test_formatting_names_match_frontend() -> None:
    source = (ROOT / "frontend/src/utils/htmlTags.ts").read_text(encoding="utf-8")
    match = re.search(
        r"export const COMPARABLE_ELEMENTS: ReadonlySet<string> = new Set\(\s*"
        r'"([^"]+)"\.split\(" "\)\s*\)',
        source,
    )
    assert match is not None
    assert set(match.group(1).split(" ")) == sanitization._COMPARABLE_ELEMENTS


def test_create_and_update_preserve_text_angles_in_both_languages() -> None:
    russian = (
        "Если x <y, запишитесь.\n\n"
        "Пишите: <ivanov@guu.ru>\n"
        "Расписание: <https://guu.ru/schedule>\n"
        "Тип: `List<String>`"
    )
    english = (
        "If x <y, sign up.\n\n"
        "Write to <ivanov@guu.ru>\n"
        "Schedule: <https://guu.ru/schedule>\n"
        "Type: `List<String>`"
    )
    created = NewsCreate(title="Notice", content=russian, content_en=english)
    assert created.content == russian
    assert created.content_en is not None
    assert created.content_en == english
    assert sanitize_rich_text(created.content) == russian
    assert sanitize_rich_text(created.content_en) == english

    updated = NewsUpdate(content=russian, content_en=english)
    assert updated.content is not None
    assert updated.content_en is not None
    assert updated.content == russian
    assert updated.content_en == english
    assert sanitize_rich_text(updated.content) == russian
    assert sanitize_rich_text(updated.content_en) == english


@pytest.mark.parametrize(
    "text",
    [
        "x <y",
        "List<String>",
        "<ivanov@guu.ru>",
        "<https://guu.ru/schedule>",
        "</unknown>",
        "x <b\nthen> y",
        "x <p и q",
        "x <q and y",
        "<<y",
        "<x<y",
        "<x<y<z",
        "<div<x>",
        "<b a=&lt;x>",
        '<p>При a <b и c = "d > 0.</p>',
        "<foo data-x=1>",
        "<foo bare>",
        "<foo onclick>",
    ],
)
def test_text_angles_are_preserved_and_idempotent(text: str) -> None:
    cleaned = sanitize_rich_text(text)
    assert cleaned == text
    assert sanitize_rich_text(cleaned) == text


@pytest.mark.parametrize(
    ("typed", "expected"),
    [
        ("<script\nalert(1)", ""),
        ("<img\nsrc=x", ""),
        ("<svg\n", ""),
        ("<div\n", ""),
        ("<scr<script>alert(1)</script>", "alert(1)"),
        ("<javascript:alert(1)>", ""),
        ("<JaVaScRiPt:x>", ""),
        ("<data:text/html,x>", ""),
        ("<vbscript:x>", ""),
        ("<file:///etc/passwd>", ""),
        ("</b", ""),
        ("</p", ""),
        ("x <b word> tail", "x <b> tail</b>"),
        (
            '<a\nhref="https://example.edu">link</a>',
            '<a href="https://example.edu" rel="noopener noreferrer">link</a>',
        ),
        ("</foo onclick=1>", "</foo onclick=1>"),
        ("<x-foo bare onclick=1>kept</x-foo>", "kept</x-foo>"),
        ("<!x", ""),
        ("<?x", ""),
        ("<b <b a=1", "<b <b a=1"),
        ("<x <y onclick=1", "&lt;x &lt;y onclick=1"),
        ("<x <y data-a=1", "<x <y data-a=1"),
        (
            "<scr<script>ipt>alert(1)</scr</script>ipt>",
            "ipt>alert(1)&lt;/script>",
        ),
        ("a\u0080b", "ab"),
        ("<\u0080script>alert(1)</script>", ""),
    ],
)
def test_rich_text_angle_rules(typed: str, expected: str) -> None:
    cleaned = sanitize_rich_text(typed)
    assert cleaned == expected
    assert sanitize_rich_text(cleaned) == cleaned


@pytest.mark.parametrize(
    "attribute",
    [
        "onclick",
        "ONFOCUS",
        "style",
        "class",
        "id",
        "href",
        "xlink:href",
        "src",
        "srcdoc",
        "action",
        "formaction",
    ],
)
def test_unknown_opening_tags_with_active_attributes_are_stripped(
    attribute: str,
) -> None:
    typed = f'<x-foo {attribute}="1">kept</x-foo>'
    cleaned = sanitize_rich_text(typed)
    assert cleaned == "kept</x-foo>"
    assert sanitize_rich_text(cleaned) == cleaned


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        ("x <y", "x &lt;y"),
        ("List<String>", "List&lt;String>"),
        ("<ivanov@guu.ru>", "&lt;ivanov@guu.ru>"),
        ("<https://guu.ru/schedule>", "&lt;https://guu.ru/schedule>"),
        ("</unknown>", "&lt;/unknown>"),
        ("</foo onclick=1>", "&lt;/foo onclick=1>"),
        ("x <b\nthen> y", "x &lt;b\nthen> y"),
        ("<!x <?x", "<!x <?x"),
        ("<b>bold</b>", "<b>bold</b>"),
        ("<script\nalert(1)", "<script\nalert(1)"),
        ("<javascript:alert(1)>", "<javascript:alert(1)>"),
        ('<x-foo onclick="1">ok</x-foo>', '<x-foo onclick="1">ok&lt;/x-foo>'),
        ("<scr<script>alert(1)</script>", "<scr<script>alert(1)</script>"),
        ("<b <b a=1", "&lt;b &lt;b a=1"),
        ("<x <y onclick=1", "&lt;x &lt;y onclick=1"),
        ("<x <y onclick=1>", "&lt;x <y onclick=1>"),
        ("<x <y data-a=1", "&lt;x &lt;y data-a=1"),
        ("<b a=&lt;x>", "&lt;b a=&lt;x>"),
        ("</b \u00a0", "&lt;/b \u00a0"),
    ],
)
def test_escape_text_angles_marks_only_non_tag_angles(raw: str, expected: str) -> None:
    assert sanitization.escape_text_angles(raw) == expected


@pytest.mark.parametrize("clean", [core_plain_text, template_clean_text])
def test_notification_summaries_keep_text_angles_and_drop_tags(
    clean: Callable[[str], str | None],
) -> None:
    body = (
        "<p>text</p> <script>bad</script> <x-foo onclick=1> "
        "List<String> <ivanov@guu.ru> <https://guu.ru/schedule> x <y"
    )
    assert clean(body) == (
        "text bad List<String> <ivanov@guu.ru> <https://guu.ru/schedule> x <y"
    )


_AFTER = " всё так.\n\nСобрание в пятницу в 18:00.\n\nАдрес: корпус 3."


@pytest.mark.parametrize(
    "head",
    [
        "При a <b и c = d",
        "If i <s then total = 5",
        "Если n <i и m = 0",
        "p <u значит, что E = mc^2",
        "if (a <b && c == d)",
        "значение <p (при t = 0)",
        "a <b x = 1\nи y > 0",
        "a <b и c = d\n\nитого e > f",
        "x <em y = 1\n\nz>",
        "x </s и c = d",
        "<b <b a=1",
        'x <b title="t" y',
        'При a <b и c = "d > 0',
        "При a <b и c = 'd > 0",
    ],
)
def test_a_formatting_name_in_prose_keeps_the_whole_body(head: str) -> None:
    body = head + _AFTER
    assert sanitize_rich_text(body) == body


def test_a_link_after_a_formatting_name_in_prose_survives() -> None:
    typed = 'При a <b и c = d, см. <a href="https://guu.ru">сайт</a>.'
    stored = sanitize_rich_text(typed)
    assert stored == (
        'При a &lt;b и c = d, см. <a href="https://guu.ru" '
        'rel="noopener noreferrer">сайт</a>.'
    )
    assert sanitize_rich_text(stored) == stored


@pytest.mark.parametrize(
    ("typed", "stored"),
    [
        ("x <b onclick=alert(1)", "x &lt;b onclick=alert(1)"),
        (
            "Если n <i id = 3, то всё",
            "Если n &lt;i id = 3, то всё",
        ),
        ("x <y id = 5 и далее", "x &lt;y id = 5 и далее"),
        ("x <q cite = 1 и далее", "x &lt;q cite = 1 и далее"),
        ('x <b class="a"\n\n> y', 'x &lt;b class="a"\n\n> y'),
        (
            "<p>Если a <y id = 5 и далее</p>",
            "<p>Если a &lt;y id = 5 и далее</p>",
        ),
        ("<x <y onclick=1>", "&lt;x "),
        (
            '<x-foo data-url="javascript:alert(1)"',
            '&lt;x-foo data-url="javascript:alert(1)"',
        ),
    ],
)
def test_a_value_that_could_act_without_ending_a_tag_is_a_reference(
    typed: str, stored: str
) -> None:
    assert sanitize_rich_text(typed) == stored
    assert sanitize_rich_text(stored) == stored


@pytest.mark.parametrize(
    ("typed", "stored"),
    [
        ('<b\ntitle="x"\n>bold</b>', '<b title="x">bold</b>'),
        ('<b\ndata-x="x"\n>bold</b>', "<b>bold</b>"),
        ("<b\n>bold</b>", "<b>bold</b>"),
        ("<q\n>kept</q>", "kept"),
        ('<a title="\n\n">x</a>y', '<a title="\n\n" rel="noopener noreferrer">x</a>y'),
        (
            '<a href="https://e.example/?q=1" title="\n\n">x</a>',
            '<a href="https://e.example/?q=1" title="\n\n" rel="noopener noreferrer">x</a>',
        ),
        ("<p\nclass=x>t</p>", "<p>t</p>"),
        ("<b\nonclick=alert(1)>t</b>", "<b>t</b>"),
        ('<b x=1\nonmouseover="alert(1)">t</b>', "<b>t</b>"),
        ("<x-foo\nonclick=alert(1)>kept</x-foo>", "kept</x-foo>"),
        ('<x-foo data-url="javascript:alert(1)">kept</x-foo>', "kept</x-foo>"),
        ("<" + "a" * 26 + "<script>alert(1)</script>", "alert(1)"),
        ("</b\n>", ""),
    ],
)
def test_a_complete_tag_is_still_handled_as_a_tag(typed: str, stored: str) -> None:
    assert sanitize_rich_text(typed) == stored
    assert sanitize_rich_text(stored) == stored


class _CountedPattern:
    """A compiled pattern that adds up the characters its matches read."""

    def __init__(self, pattern: re.Pattern[str], read: list[int]) -> None:
        self._pattern = pattern
        self._read = read
        self._separators = re.compile(r"[\t\n\f\r /]*")

    def match(self, source: str, position: int) -> re.Match[str] | None:
        found = self._pattern.match(source, position)
        end = found or self._separators.match(source, position)
        assert end is not None
        self._read.append(end.end() - position + 1)
        return found


@pytest.mark.parametrize(
    "angle",
    # The last two have an unquoted value that holds every later angle.
    ["<x", "<x\n", "<b ", "<x a=1 ", " <x b=' \"z=' c=\"", "<a/x=", "<x/y="],
)
def test_reading_unclosed_angles_takes_work_in_proportion_to_the_length(
    monkeypatch: pytest.MonkeyPatch, angle: str
) -> None:
    pattern = sanitization._ATTRIBUTE

    def work(size: int) -> int:
        read: list[int] = []
        monkeypatch.setattr(sanitization, "_ATTRIBUTE", _CountedPattern(pattern, read))
        sanitization.escape_text_angles(angle * size + " " * (4 * size) + ">")
        return sum(read)

    assert work(400) <= 2.5 * work(200)


@pytest.mark.parametrize(
    ("text", "escaped"),
    [
        ("List<A>", "List&lt;A>"),
        ("List<B>", "List&lt;B>"),
        ("List<I>", "List&lt;I>"),
        ("List<S>", "List&lt;S>"),
        ("List<U>", "List&lt;U>"),
        ("List<P>", "List&lt;P>"),
        ("List<Q>", "List&lt;Q>"),
        ("List<a>", "List&lt;a>"),
        ("List<b>", "List&lt;b>"),
        ("List<i>", "List&lt;i>"),
        ("List<s>", "List&lt;s>"),
        ("List<u>", "List&lt;u>"),
        ("List<p>", "List&lt;p>"),
        ("List<q>", "List&lt;q>"),
        ("Type<Em>", "Type&lt;Em>"),
        ("Box<StRoNg>", "Box&lt;StRoNg>"),
        ("Node<Code>", "Node&lt;Code>"),
        ("Список<A>", "Список&lt;A>"),
        ("Vec2<B>", "Vec2&lt;B>"),
        ("my_list<I>", "my_list&lt;I>"),
        ("Pair<List<A>, Map<P, Q>>", "Pair&lt;List&lt;A>, Map&lt;P, Q>>"),
        ("List<B> and List<B>", "List&lt;B> and List&lt;B>"),
    ],
)
def test_unclosed_generic_type_angles_stay_as_text(text: str, escaped: str) -> None:
    assert sanitize_rich_text(text) == text
    assert sanitize_rich_text(sanitize_rich_text(text)) == text
    assert sanitization.escape_text_angles(text) == escaped
    assert core_plain_text(text) == text
    assert template_clean_text(text) == text


@pytest.mark.parametrize(
    ("typed", "expected"),
    [
        ("<b>bold</b>", "<b>bold</b>"),
        ("<i>italic</i>", "<i>italic</i>"),
        ("<B>Bold</B>", "<b>Bold</b>"),
        ("foo<b>bar</b>", "foo<b>bar</b>"),
        ("List<B> and <b>bold</b>", "List<B> and <b>bold</b>"),
        (
            "<b>Use List<B> and <i>List<I></i></b>",
            "<b>Use List<B> and <i>List<I></i></b>",
        ),
        ("<p>Type List<P> here</p>", "<p>Type List<P> here</p>"),
        ("Hello<br>World", "Hello<br>World"),
        ("<b>unclosed bold", "<b>unclosed bold</b>"),
    ],
)
def test_ordinary_formatting_tags_and_br_keep_working(
    typed: str, expected: str
) -> None:
    cleaned = sanitize_rich_text(typed)
    assert cleaned == expected
    assert sanitize_rich_text(cleaned) == expected


def test_generic_like_tags_with_attributes_are_never_kept_as_literal_text() -> None:
    js_link = sanitize_rich_text('List<A href="javascript:alert(1)">x</a>')
    assert "javascript:" not in js_link.lower()
    assert "href=" not in js_link.lower()

    onclick = sanitize_rich_text('List<B onclick="alert(1)">x')
    assert "onclick" not in onclick.lower()

    onmouseover = sanitize_rich_text('List<A ONMOUSEOVER="alert(1)">')
    assert "onmouseover" not in onmouseover.lower()

    styled = sanitize_rich_text('List<B style="color:red">x')
    assert "style=" not in styled.lower()

    titled = sanitize_rich_text('List<A title="x">')
    assert titled == 'List<a title="x" rel="noopener noreferrer"></a>'

    safe_link = sanitize_rich_text('List<A href="https://example.com">link</a>')
    assert (
        safe_link
        == 'List<a href="https://example.com" rel="noopener noreferrer">link</a>'
    )


def test_nested_and_broken_tags_after_words_remain_safe() -> None:
    nested_script = sanitize_rich_text("List<A<script>alert(1)</script>>")
    assert "<script" not in nested_script.lower()
    assert nested_script == "Listalert(1)>"

    script_after = sanitize_rich_text("List<B><script>alert(1)</script>")
    assert "<script" not in script_after.lower()
    assert "alert(1)" not in script_after
    assert "List<B>" in script_after

    img_after = sanitize_rich_text("List<B><img src=x onerror=alert(1)>")
    assert "<img" not in img_after.lower()
    assert "onerror" not in img_after.lower()
    assert "List<B>" in img_after

    broken_b_close = sanitize_rich_text("List<B></b")
    assert broken_b_close == "List<B>"

    broken_a_close = sanitize_rich_text("List<A></a &lt;x>")
    assert broken_a_close == "List<A></a &lt;x>"
    assert sanitize_rich_text(broken_a_close) == broken_a_close

    for dangerous in (
        "foo<script>alert(1)</script>",
        "foo<svg onload=1>",
        "foo<iframe src=x>",
    ):
        assert sanitize_rich_text(dangerous) == "foo"


@pytest.mark.parametrize(
    ("typed", "escaped", "expected_cleaned"),
    [
        (
            'List<B> <i title="</b>">ok</i>',
            'List&lt;B> <i title="</b>">ok</i>',
            'List<B> <i title="&lt;/b>">ok</i>',
        ),
        (
            'List<B> <div title="</b>">ok</div>',
            'List&lt;B> <div title="</b>">ok</div>',
            "List<B> ok",
        ),
        (
            'List<A> <a title="</b>" href="https://example.com">link</a>',
            'List&lt;A> <a title="</b>" href="https://example.com">link</a>',
            'List<A> <a title="&lt;/b>" href="https://example.com" rel="noopener noreferrer">link</a>',
        ),
        (
            'List<B> <a title="List<A>" href="https://example.com">link</a>',
            'List&lt;B> <a title="List<A>" href="https://example.com">link</a>',
            'List<B> <a title="List&lt;A>" href="https://example.com" rel="noopener noreferrer">link</a>',
        ),
    ],
)
def test_closing_tag_inside_quoted_attribute_does_not_drop_word_tag_text(
    typed: str, escaped: str, expected_cleaned: str
) -> None:
    assert sanitization.escape_text_angles(typed) == escaped
    assert sanitize_rich_text(typed) == expected_cleaned


@pytest.mark.parametrize(
    ("typed", "escaped", "expected_cleaned"),
    [
        (
            'List<B> <div\n  hidden title="</b>">ok</div>',
            'List&lt;B> <div\n  hidden title="</b>">ok</div>',
            "List<B> ok",
        ),
        (
            'List<B> <div\n  data-x=1 title="</b>">ok</div>',
            'List&lt;B> <div\n  data-x=1 title="</b>">ok</div>',
            "List<B> ok",
        ),
        (
            'List<B> <custom-tag title="</b>">ok</custom-tag>',
            'List&lt;B> &lt;custom-tag title="</b>">ok&lt;/custom-tag>',
            None,
        ),
        (
            "List<B> <!-- </b> -->ok",
            "List&lt;B> <!-- </b> -->ok",
            "List<B> ok",
        ),
        (
            'List<B> <script>var s="</b>"</script>ok',
            'List&lt;B> <script>var s="</b>"</script>ok',
            "List<B> ok",
        ),
        (
            "List<B> <style>/* </b> */</style>",
            "List&lt;B> <style>/* </b> */</style>",
            None,
        ),
        (
            "List<B> <textarea></b></textarea>",
            "List&lt;B> <textarea></b></textarea>",
            None,
        ),
        (
            "List<B> <!-- </b>",
            "List&lt;B> <!-- </b>",
            None,
        ),
        (
            "List<B> <script></b>",
            "List&lt;B> <script></b>",
            None,
        ),
        (
            "List<B> <script></b></script >ok",
            "List&lt;B> <script></b></script >ok",
            "List<B> ok",
        ),
        (
            "List<B> <script></b></script ",
            "List&lt;B> <script></b></script ",
            None,
        ),
        (
            "List<B> <plaintext></b>",
            "List&lt;B> <plaintext></b>",
            None,
        ),
        (
            'List<B> <custom-tag hidden title="</b>">ok</custom-tag>',
            'List&lt;B> &lt;custom-tag hidden title="</b>">ok&lt;/custom-tag>',
            None,
        ),
        (
            'List<B> <custom-tag data-x=1 title="</b>">ok</custom-tag>',
            'List&lt;B> &lt;custom-tag data-x=1 title="</b>">ok&lt;/custom-tag>',
            None,
        ),
        (
            "List<B> <custom-tag data-x=1 title='</b>'>ok</custom-tag>",
            "List&lt;B> &lt;custom-tag data-x=1 title='</b>'>ok&lt;/custom-tag>",
            None,
        ),
        (
            "List<B> <custom-tag data-x=1>ok</custom-tag>",
            "List&lt;B> &lt;custom-tag data-x=1>ok&lt;/custom-tag>",
            None,
        ),
    ],
)
def test_closing_tag_in_attributes_comments_and_raw_text_preserves_word_tag(
    typed: str, escaped: str, expected_cleaned: str | None
) -> None:
    assert sanitization.escape_text_angles(typed) == escaped
    cleaned = sanitize_rich_text(typed)
    assert "List<B>" in cleaned
    assert "<b>" not in cleaned.replace("List<B>", "", 1).lower()
    assert "</b>" not in cleaned.lower()
    assert "<script" not in cleaned.lower()
    assert "<style" not in cleaned.lower()
    assert "<textarea" not in cleaned.lower()
    if expected_cleaned is not None:
        assert cleaned == expected_cleaned
    assert sanitize_rich_text(cleaned) == cleaned


@pytest.mark.parametrize("sample", ["List<A> ", "List<B> "])
def test_generic_type_angles_take_work_in_proportion_to_the_length(
    monkeypatch: pytest.MonkeyPatch, sample: str
) -> None:
    pattern = sanitization._ATTRIBUTE

    def work(size: int) -> int:
        read: list[int] = []
        monkeypatch.setattr(sanitization, "_ATTRIBUTE", _CountedPattern(pattern, read))
        sanitization.escape_text_angles(sample * size)
        return sum(read)

    assert work(400) <= 2.5 * work(200)


class _CountedQuoteSearches(str):
    """A text that counts how many characters are searched for a quote."""

    searched = 0

    def find(self, sub: str, start: Any = 0, end: Any = None, /) -> int:
        stop = len(self) if end is None else end
        found = super().find(sub, start, stop)
        if sub in ('"', "'"):
            self.searched += (stop if found == -1 else found) - start
        return found


def test_angles_inside_one_long_name_search_its_attributes_for_a_quote_once() -> None:
    # Each "<" of the name leads to the same attributes, and no quote ends them.
    body = _CountedQuoteSearches("<x" * 2000 + " a=1" * 2000 + ">")

    sanitization.escape_text_angles(body)

    assert 0 < body.searched <= 2 * len(body)


@pytest.mark.parametrize("blank", ["", "   "], ids=["empty", "whitespace"])
def test_news_create_normalizes_blank_content_en_to_none(blank: str) -> None:
    created = NewsCreate(title="Notice", content="Body", content_en=blank)
    assert created.content_en is None


@pytest.mark.parametrize("blank", ["", "   "], ids=["empty", "whitespace"])
def test_news_update_normalizes_blank_content_en_to_none(blank: str) -> None:
    updated = NewsUpdate(content_en=blank)
    assert updated.content_en is None


def test_news_create_preserves_non_blank_html_content_en() -> None:
    created = NewsCreate(title="Notice", content="Body", content_en="<p>Hello</p>")
    assert created.content_en == "<p>Hello</p>"


def test_blank_content_en_keeps_edit_version_and_idempotent_retry() -> None:
    fields = NewsUpdate.model_fields
    baseline = SimpleNamespace(
        title="Notice",
        content="Body",
        title_en=None,
        content_en=None,
        image_url=None,
    )
    initial_version = edit_version(baseline, fields)
    created_blank = NewsCreate(title="Notice", content="Body", content_en="")
    created_record = SimpleNamespace(
        title=created_blank.title,
        content=created_blank.content,
        title_en=created_blank.title_en,
        content_en=created_blank.content_en,
        image_url=created_blank.image_url,
    )
    assert edit_version(created_record, fields) == initial_version

    stored_after_edit = SimpleNamespace(
        title="Updated",
        content="Body",
        title_en=None,
        content_en=None,
        image_url=None,
    )
    retry_payload = NewsUpdate(title="Updated", content_en="")
    updates = retry_payload.model_dump(exclude_unset=True)
    result = edit_needs_write(
        stored_after_edit, fields, updates, f'"{initial_version}"'
    )
    assert result is False
