"""
Input sanitization utilities.

Provides consistent sanitization for user input to prevent XSS, path traversal,
and other injection attacks.

HTML sanitization is powered by ``nh3`` — a Python binding for Mozilla's Ammonia
library (written in Rust). Ammonia parses HTML with the same html5ever engine used
by Firefox, which eliminates entire classes of bypass attacks that affect regex-based
sanitisers (pre-encoded entities, malformed tags, encoding tricks, etc.).
"""

from __future__ import annotations

import re
import unicodedata
from bisect import bisect_left
from html.entities import html5
from itertools import accumulate
from pathlib import Path
from typing import Any, NamedTuple

import nh3

# ---------------------------------------------------------------------------
# Tag / attribute allow-lists
# ---------------------------------------------------------------------------

# Tags allowed in plain text that permits *basic* inline formatting only.
_BASIC_TAGS: set[str] = {"b", "i", "em", "strong"}

# Tags allowed in rich-text editor output.
ALLOWED_RICH_TEXT_TAGS: frozenset[str] = frozenset(
    {
        "p",
        "br",
        "b",
        "i",
        "em",
        "strong",
        "u",
        "s",
        "strike",
        "h1",
        "h2",
        "h3",
        "h4",
        "h5",
        "h6",
        "ul",
        "ol",
        "li",
        "a",
        "blockquote",
        "code",
        "pre",
    }
)

# Per-element attribute allow-lists consumed by nh3.
# Only <a> needs attributes; all other tags are stripped of their attributes
# automatically by nh3 when not listed here.
_RICH_TEXT_ATTRIBUTES: dict[str, set[str]] = {
    "a": {"href", "title", "target"},
}

# URL schemes permitted inside href attributes.
# ``nh3`` enforces this at the parser level — ``javascript:`` / ``data:``
# can never appear in the output regardless of encoding tricks.
_SAFE_URL_SCHEMES: set[str] = {"http", "https"}


# Elements an HTML parser knows, living and obsolete, with the roots of the two
# foreign vocabularies. The web renderer lists the same names
# (frontend/src/utils/htmlTags.ts).
_HTML_ELEMENTS: frozenset[str] = frozenset(
    "a abbr acronym address applet area article aside audio b base basefont bdi bdo "
    "bgsound big blink blockquote body br button canvas caption center cite code col "
    "colgroup data datalist dd del details dfn dialog dir div dl dt em embed "
    "fencedframe fieldset figcaption figure font footer form frame frameset h1 h2 h3 "
    "h4 h5 h6 head header hgroup hr html i iframe image img input ins isindex kbd "
    "keygen label legend li link listing main map mark marquee math menu menuitem "
    "meta meter multicol nav nextid nobr noembed noframes noscript object ol "
    "optgroup option output p param picture plaintext portal pre progress q rb rp rt "
    "rtc ruby s samp script search section select selectedcontent slot small source "
    "spacer span strike strong style sub summary sup svg table tbody td template "
    "textarea tfoot th thead time title tr track tt u ul var video wbr xmp".split()
)
# Formatting names that also serve as variables, as in "x <b".
_COMPARABLE_ELEMENTS: frozenset[str] = ALLOWED_RICH_TEXT_TAGS | {"q"}
# Non-void comparable tags that can appear bare right after a word, as in "List<A>".
_WORD_TEXT_ELEMENTS: frozenset[str] = _COMPARABLE_ELEMENTS - {"br"}
_OTHER_ELEMENTS = _HTML_ELEMENTS - _COMPARABLE_ELEMENTS
# HTML elements whose content is raw text or RCDATA until their matching end tag.
_RAW_TEXT_ELEMENTS: frozenset[str] = frozenset(
    {
        "script",
        "style",
        "textarea",
        "title",
        "xmp",
        "iframe",
        "noembed",
        "noframes",
        "noscript",
        "plaintext",
    }
)
_RAW_TEXT_END_PATTERNS: dict[str, re.Pattern[str]] = {
    tag: re.compile(rf"</{tag}[\t\n\f\r />]", re.ASCII | re.IGNORECASE)
    for tag in _RAW_TEXT_ELEMENTS
    if tag != "plaintext"
}
_LETTER_ANGLE = re.compile(r"<(?=(/?)[A-Za-z])")
_NAME_END = re.compile(r"[\t\n\f\r />]")
# The name of one attribute and its "=", read as an HTML tokenizer reads them.
# _value_end reads the value: a pattern would read an unquoted one again for every
# "<" inside it, in time that grows with the square of the length.
_ATTRIBUTE = re.compile(
    r"[\t\n\f\r /]*([^\t\n\f\r />][^\t\n\f\r />=]*)([\t\n\f\r ]*=[\t\n\f\r ]*)?"
)
# What ends an unquoted value.
_VALUE_END = re.compile(r"[\t\n\f\r >]")
# What closes a tag after its last attribute.
_TAG_END = re.compile(r"[\t\n\f\r /]*>")
# What closes an HTML comment once its opening marker is read.
_COMMENT_END = re.compile(r"--!?>")
# A blank line ends a paragraph: what seems to be one tag across it is prose.
_BLANK_LINE = re.compile(r"\n[\t\f\r ]*\n")
# Another "<", typed or already a reference, as no real tag has outside quotes.
_NEXT_ANGLE = re.compile(r"<|&lt;")
# An attribute that runs script, loads or links, restyles the page or names an
# element.
_ACTIVE_ATTRIBUTE = re.compile(
    r"on[a-z]+|style|class|id|(?:xlink:)?href|src|srcdoc|action|formaction",
    re.ASCII | re.IGNORECASE,
)
# An attribute value with a dangerous URL scheme, even on an unknown tag.
_UNSAFE_SCHEME_VALUE = re.compile(
    r"""["']?[\t\n\f\r ]*(?:javascript|data|vbscript|file):""",
    re.ASCII | re.IGNORECASE,
)
# "<javascript:…>" is a Markdown link, though no HTML parser gives it a meaning.
_DANGEROUS_SCHEMES = ("javascript:", "data:", "vbscript:", "file:")
# Marks a "<" that is text while nh3 reads the value. No character reference can
# produce U+0080, and a typed one is removed first.
_TEXT_MARK = "\u0080"

# nh3 serializes text for HTML, so it writes ``&``, ``<``, ``>`` and U+00A0 as
# character references. News bodies are Markdown and are also shown as plain
# text, so the reference is turned back into the character wherever an HTML
# parser reads that character exactly like the reference. A typed reference for a
# ``<`` that could open a tag, comment or declaration and an ``&`` that could
# start a reference stay escaped; a control character or BOM counts as such,
# because removing it later would join its neighbours. Migration 202612220005
# applies the same patterns.
_HIDDEN = r"\u0001-\u0008\u000b\u000c\u000e-\u001f\u007f\ufeff"
_LEGACY_REFERENCES = "|".join(
    sorted((name for name in html5 if not name.endswith(";")), reverse=True)
)
_RESTORABLE_REFERENCES: tuple[tuple[re.Pattern[str], str], ...] = (
    (re.compile(rf"&lt;(?![A-Za-z!/?{_HIDDEN}])"), "<"),
    (re.compile("&gt;"), ">"),
    (re.compile("&nbsp;"), "\u00a0"),
    (
        re.compile(
            rf"&amp;(?!#[0-9]|#[xX][0-9A-Fa-f]|[A-Za-z][A-Za-z0-9]*;"
            rf"|[{_HIDDEN}]|({_LEGACY_REFERENCES}))"
        ),
        "&",
    ),
)
_CONTROL_AND_BOM = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\ufeff]")
# A parser can repair a malformed fragment differently on a second pass.
_MAX_CLEAN_PASSES = 8


class _Attributes(NamedTuple):
    """What an HTML tokenizer reads from one position to the end of the tag."""

    valued: bool  # an attribute has a value
    active: bool  # an attribute that could act has a value
    quoted: bool  # every attribute has a quoted value
    angled: bool  # another "<" stands outside quotes
    multiline: bool  # a line break stands before ">"
    ended: bool  # ">" ends the tag before a blank line
    closed: bool  # ">" ends the tag (even across a blank line)
    end: int  # position immediately after ">" (or where scanning stopped)


def _value_end(source: str, start: int, value_ends: list[int]) -> int:
    """Where the attribute value that starts at ``start`` ends.

    ``value_ends`` is filled on first use and holds, in rising order, each
    position that ends an unquoted value.
    """
    quote = source[start : start + 1]
    if quote in {'"', "'"}:
        # Only this value reads up to the next quote of its kind.
        closing = source.find(quote, start + 1)
        return len(source) if closing == -1 else closing + 1
    if not value_ends:
        value_ends.extend(match.start() for match in _VALUE_END.finditer(source))
        value_ends.append(len(source))
    return value_ends[bisect_left(value_ends, start)]


def _read_attributes(
    source: str,
    position: int,
    seen: dict[int, _Attributes],
    value_ends: list[int],
) -> _Attributes:
    """Read the attributes from ``position`` on, each position once for all angles.

    Values are searched in place, never copied: many of them can overlap.
    """
    path: list[tuple[int, re.Match[str], int]] = []
    while position not in seen:
        attribute = _ATTRIBUTE.match(source, position)
        if attribute is None:  # ">" or the end of the text
            end = _TAG_END.match(source, position)
            gap_end = end.end() if end is not None else position
            closed = end is not None
            ended = closed and _BLANK_LINE.search(source, position, gap_end) is None
            multiline = source.find("\n", position, gap_end) != -1
            seen[position] = _Attributes(
                False, False, True, False, multiline, ended, closed, gap_end
            )
            break
        after = attribute.end()
        if attribute[2] is not None:
            after = _value_end(source, after, value_ends)
        path.append((position, attribute, after))
        position = after
    found = seen[position]
    for start, attribute, end_of in reversed(path):
        name = attribute[1]
        value = None if attribute[2] is None else attribute.end()
        quote_led = value is not None and source[value : value + 1] in {'"', "'"}
        quoted = (
            value is not None
            and quote_led
            and end_of - value > 1
            and source[end_of - 1] == source[value]
        )
        # An unquoted value holds no line break, so only the part before it can.
        lines_end = end_of if value is None or quote_led else value
        blank_end = value if quoted and value is not None else lines_end
        angled = _NEXT_ANGLE.search(name) is not None or (
            value is not None
            and not quoted
            and _NEXT_ANGLE.search(source, value, end_of) is not None
        )
        is_active = value is not None and (
            _ACTIVE_ATTRIBUTE.fullmatch(name) is not None
            or _UNSAFE_SCHEME_VALUE.match(source, value, end_of) is not None
        )
        found = _Attributes(
            valued=found.valued or value is not None,
            active=found.active or is_active,
            quoted=found.quoted and quoted,
            angled=found.angled or angled,
            multiline=found.multiline or source.find("\n", start, lines_end) != -1,
            ended=found.ended and _BLANK_LINE.search(source, start, blank_end) is None,
            closed=found.closed,
            end=found.end,
        )
        seen[start] = found
    return found


def _is_word_char_before(source: str, offset: int) -> bool:
    """True when the character directly before ``offset`` is a word character."""
    return offset > 0 and (source[offset - 1].isalnum() or source[offset - 1] == "_")


def _advance_past_comments(
    source: str, offset: int, word_tag_end: int, comment_search: int
) -> tuple[int, int]:
    """Skip HTML comments starting before ``offset`` without rescanning."""
    if comment_search < word_tag_end:
        comment_search = word_tag_end
    while comment_search < offset:
        comment_start = source.find("<!--", comment_search)
        if comment_start == -1:
            comment_search = len(source)
            break
        if comment_start >= offset:
            comment_search = comment_start
            break
        body_start = comment_start + 4
        if source.startswith(">", body_start):
            word_tag_end = body_start + 1
        elif source.startswith("->", body_start):
            word_tag_end = body_start + 2
        else:
            end_match = _COMMENT_END.search(source, body_start)
            if end_match is None:
                return len(source), len(source)
            word_tag_end = end_match.end()
        comment_search = word_tag_end
    return word_tag_end, comment_search


def _raw_text_end(source: str, name: str, start: int) -> int:
    """Position immediately after the closing tag of a raw-text element."""
    if name == "plaintext":
        return len(source)
    match = _RAW_TEXT_END_PATTERNS[name].search(source, start)
    if match is None:
        return len(source)
    if source[match.end() - 1] == ">":
        return match.end()
    close = source.find(">", match.end())
    return len(source) if close == -1 else close + 1


def _text_angles(source: str) -> dict[int, bool]:
    """Each "<" before a letter that readers are meant to see, in rising order.

    Such a "<" belongs to no tag: the name after it is no HTML element, or it is
    a formatting name whose tag neither ends on its line without stray angles or
    blank lines nor is well formed over several lines. A would-be tag that could
    act on a page and a link with a dangerous scheme are never text. The value
    of a position says that its "<" must stay a character reference: written as
    the character, an HTML parser could read an attribute that acts from it.
    """
    angles: dict[int, bool] = {}
    seen: dict[int, _Attributes] = {}
    value_ends: list[int] = []
    real_open: dict[str, int] = {}
    word_open: dict[str, list[int]] = {}
    word_tag_end = 0
    comment_search = 0
    visible_end = len(source.rstrip(" \t\n\f\r"))
    name_end = -1
    other_in_name = -1
    # Every "<" inside one long name asks about the same attributes: search them
    # for a quote once.
    quoteless_name_end = -1
    for angle in _LETTER_ANGLE.finditer(source):
        offset = angle.start()
        if offset >= word_tag_end:
            word_tag_end, comment_search = _advance_past_comments(
                source, offset, word_tag_end, comment_search
            )
        closing = bool(angle[1])
        start = angle.end(1)
        if start > name_end:
            end = _NAME_END.search(source, start)
            name_end = end.start() if end else len(source)
            other_in_name = -1
            scan = source.find("<", start, name_end)
            while scan != -1:
                next_lt = source.find("<", scan + 1, name_end)
                seg_end = next_lt if next_lt != -1 else name_end
                if source[scan + 1 : seg_end].lower() in _OTHER_ELEMENTS:
                    other_in_name = scan
                scan = next_lt
        # No element name is nearly this long.
        name = source[start : min(name_end, start + 32)].lower()
        # "<scr<script>" hides a tag inside its name.
        if (
            name in _OTHER_ELEMENTS
            or start <= other_in_name
            or name.startswith(_DANGEROUS_SCHEMES)
        ):
            if (
                name in _OTHER_ELEMENTS
                and not closing
                and start > other_in_name
                and offset >= word_tag_end
            ):
                read = _read_attributes(source, name_end, seen, value_ends)
                if read.closed:
                    word_tag_end = (
                        _raw_text_end(source, name, read.end)
                        if name in _RAW_TEXT_ELEMENTS
                        else read.end
                    )
            continue
        acts = False
        if name not in _COMPARABLE_ELEMENTS:
            # The attributes of an end tag have no effect.
            if not closing:
                read = _read_attributes(source, name_end, seen, value_ends)
                if (
                    offset >= word_tag_end
                    and name_end != quoteless_name_end
                    and read.ended
                    and not read.angled
                    and read.valued
                ):
                    if (
                        source.find('"', name_end, read.end) != -1
                        or source.find("'", name_end, read.end) != -1
                    ):
                        word_tag_end = read.end
                    else:
                        quoteless_name_end = name_end
                if read.active and read.ended and not read.angled:
                    continue
                acts = read.active
        elif closing:
            read = _read_attributes(source, name_end, seen, value_ends)
            # A closer with nothing after it hides no text.
            if (read.ended and not read.angled) or name_end >= visible_end:
                if (
                    offset >= word_tag_end
                    and read.ended
                    and not read.angled
                    and name in _WORD_TEXT_ELEMENTS
                ):
                    if real_open.get(name, 0) > 0:
                        real_open[name] -= 1
                    elif word_open.get(name):
                        del angles[word_open[name].pop()]
                continue
        else:
            read = _read_attributes(source, name_end, seen, value_ends)
            if (
                read.ended
                and not read.angled
                and (not read.multiline or read.active or read.quoted)
            ):
                if offset >= word_tag_end:
                    word_tag_end = read.end
                    if name in _WORD_TEXT_ELEMENTS:
                        is_bare_after_word = (
                            name_end < len(source)
                            and source[name_end] == ">"
                            and _is_word_char_before(source, offset)
                        )
                        if is_bare_after_word:
                            word_open.setdefault(name, []).append(offset)
                            angles[offset] = False
                        else:
                            real_open[name] = real_open.get(name, 0) + 1
                continue
            # "q" is no allowed element, so it may not carry any value.
            acts = read.active or (read.valued and name not in ALLOWED_RICH_TEXT_TAGS)
        angles[offset] = acts
    return angles


def _replace_angles(source: str, replacements: dict[int, str]) -> str:
    """Put each replacement in place of the "<" at its position, in rising order."""
    pieces: list[str] = []
    copied = 0
    for position, replacement in replacements.items():
        pieces += (source[copied:position], replacement)
        copied = position + 1
    pieces.append(source[copied:])
    return "".join(pieces)


def escape_text_angles(text: str) -> str:
    """Escape each "<" that readers see, before a tag stripper reads ``text``."""
    return _replace_angles(text, dict.fromkeys(_text_angles(text), "&lt;"))


def _write_text_angles(cleaned: str) -> str:
    """Write each marked "<" as the character, unless cleaning made it markup.

    Removing an element can join text into a tag, so the rule is applied again to
    the cleaned value.
    """
    pieces = cleaned.split("<" + _TEXT_MARK)
    marked = [end - 1 for end in accumulate(len(piece) + 1 for piece in pieces[:-1])]
    written = "<".join(pieces)
    angles = _text_angles(written) if marked else {}
    return _replace_angles(
        written,
        {position: "&lt;" for position in marked if angles.get(position, True)},
    )


def _restore_literal_characters(cleaned: str) -> str:
    """Undo the serializer's escapes that an HTML parser does not need."""
    for pattern, character in _RESTORABLE_REFERENCES:
        cleaned = pattern.sub(character, cleaned)
    return cleaned


def _clean_rich_text(source: str) -> str:
    """One allow-list pass; control characters and BOM never survive it."""
    cleaned = nh3.clean(
        _CONTROL_AND_BOM.sub("", source),
        tags=set(ALLOWED_RICH_TEXT_TAGS),
        attributes=_RICH_TEXT_ATTRIBUTES,
        url_schemes=_SAFE_URL_SCHEMES,
        strip_comments=True,
        # nh3 automatically adds rel="noopener noreferrer" to every <a> tag.
        link_rel="noopener noreferrer",
    )
    return _CONTROL_AND_BOM.sub("", cleaned)


def sanitize_html(text: str, allow_basic_tags: bool = False) -> str:
    """Sanitize HTML from user input.

    Args:
        text: User input text.
        allow_basic_tags: If ``True``, allow ``<b>``, ``<i>``, ``<em>``,
            ``<strong>`` inline formatting tags.

    Returns:
        Sanitized text.  When *allow_basic_tags* is ``False`` all HTML tags
        are stripped and the text is returned as plain text (HTML entities
        are preserved so the output is safe to embed in HTML).
    """
    if not text:
        return ""
    if not allow_basic_tags:
        # Strip every tag — pure plain-text output.
        return nh3.clean(text, tags=set())
    # Allow only the four safe inline-formatting tags; no attributes.
    return nh3.clean(text, tags=_BASIC_TAGS, attributes={})


def sanitize_rich_text(html_content: str) -> str:
    """Sanitize a Markdown or rich-text body using a whitelist approach.

    Allows a limited set of safe HTML tags for rich-text editors while
    stripping all dangerous elements and attributes.  URL schemes are
    restricted to ``http`` and ``https`` — ``javascript:``, ``data:``,
    ``vbscript:`` and similar schemes are rejected at the parser level by
    ``nh3`` and can never appear in the output.

    Args:
        html_content: Raw text from user input.

    Returns:
        The text as typed, containing only allowed tags and attributes. A "<"
        that belongs to no tag stays as typed, as in "x <y" or "<name@host>"; one
        that would give a tag an attribute that could act stays visible as
        "&lt;". The result is not HTML-escaped, so a consumer that builds HTML
        from it must sanitize or escape it itself. Saving the result again returns
        it unchanged.
    """
    if not html_content:
        return ""
    try:
        source = _CONTROL_AND_BOM.sub("", html_content.replace(_TEXT_MARK, ""))
        marked = {
            position: "&lt;" if acts else "<" + _TEXT_MARK
            for position, acts in _text_angles(source).items()
        }
        cleaned = _clean_rich_text(_replace_angles(source, marked))
        for _ in range(_MAX_CLEAN_PASSES - 1):
            again = _clean_rich_text(cleaned)
            if again == cleaned:
                break
            cleaned = again
        return _write_text_angles(_restore_literal_characters(cleaned))
    except Exception as e:  # RZ-22-01-JUSTIFIED: convert-to-domain — converts nh3 errors to HTTPException
        import structlog
        from fastapi import HTTPException

        logger = structlog.get_logger(__name__)
        # The error's message and traceback may quote the user's text.
        logger.error("sanitization_failed", error_type=type(e).__name__)
        # The client translates the code; the message is for other API callers.
        raise HTTPException(
            status_code=400,
            detail={
                "error": "text_processing_failed",
                "message": (
                    "The text could not be processed. "
                    "Remove unusual formatting and try again."
                ),
            },
        ) from e


def sanitize_filename(filename: str, max_length: int = 255) -> str:
    """
    Sanitize a filename to prevent path traversal and invalid characters.

    Args:
        filename: User-provided filename
        max_length: Maximum allowed length

    Returns:
        Safe filename
    """
    if not filename:
        return "unnamed"

    # Normalize unicode
    filename = unicodedata.normalize("NFKD", filename)

    # Remove path separators
    filename = filename.replace("/", "_").replace("\\", "_")

    # Remove null bytes and other control characters
    filename = re.sub(r"[\x00-\x1f\x7f]", "", filename)

    # Remove dangerous patterns
    filename = filename.lstrip(".")  # Prevent hidden files
    filename = re.sub(r"\.{2,}", ".", filename)  # Remove multiple dots

    # Remove or replace invalid Windows characters
    invalid_chars = r'[<>:"|?*]'
    filename = re.sub(invalid_chars, "_", filename)

    # Strip whitespace
    filename = filename.strip()

    # Truncate to max length while preserving extension
    if len(filename) > max_length:
        name, sep, ext = filename.rpartition(".")
        if sep == "." and ext:
            max_name_len = max_length - len(ext) - 1
            if max_name_len > 0:
                filename = f"{name[:max_name_len]}.{ext}"
            else:
                filename = filename[:max_length]
        else:
            filename = filename[:max_length]

    return filename or "unnamed"


def sanitize_path(path: str, base_dir: str | Path) -> Path | None:
    """
    Sanitize a path to prevent directory traversal.

    Args:
        path: User-provided path
        base_dir: Base directory that path must be within

    Returns:
        Safe absolute path, or None if path escapes base_dir
    """
    if "\x00" in path:
        return None
    try:
        base = Path(base_dir).resolve()
        user_path = (base / path).resolve()

        # Check if resolved path is within base
        if base in user_path.parents or user_path == base:
            return user_path
        return None
    except (ValueError, OSError):
        return None


def sanitize_email(email: str) -> str:
    """
    Normalize and sanitize an email address.

    Args:
        email: User-provided email

    Returns:
        Normalized email (lowercase, stripped)
    """
    return email.strip().lower() if email else ""


def sanitize_url(
    url: str, allowed_schemes: tuple[str, ...] = ("http", "https")
) -> str | None:
    """
    Validate and sanitize a URL with SSRF protections.

    Args:
        url: User-provided URL
        allowed_schemes: Tuple of allowed schemes

    Returns:
        Sanitized URL or None if invalid/dangerous
    """
    from ipaddress import ip_address
    from urllib.parse import urlparse

    if not url:
        return None

    url = url.strip()

    # Block dangerous scheme patterns early (case-insensitive)
    lower_url = url.lower()
    dangerous_patterns = ("javascript:", "data:", "vbscript:", "file:")
    if any(pattern in lower_url for pattern in dangerous_patterns):
        return None

    try:
        parsed = urlparse(url)

        # Check scheme
        if parsed.scheme.lower() not in allowed_schemes:
            return None

        # Check for netloc (domain)
        if not parsed.netloc:
            return None

        # Block credentials in URL (potential for phishing/SSRF)
        if parsed.username or parsed.password:
            return None

        # Extract hostname (strip port if present)
        hostname = parsed.hostname
        if not hostname:
            return None

        # Block unicode domain exploits (IDN homograph attacks).
        # Valid ASCII punycode domains (xn--...) already pass encode("ascii") above;
        # any hostname raising UnicodeEncodeError contains raw non-ASCII characters.
        try:
            hostname.encode("ascii")
        except UnicodeEncodeError:
            return None

        # Block private/local/multicast/unspecified IP addresses (SSRF protection)
        try:
            ip = ip_address(hostname)
            if (
                ip.is_private
                or ip.is_loopback
                or ip.is_reserved
                or ip.is_link_local
                or ip.is_multicast
                or ip.is_unspecified
            ):
                return None
        except ValueError:
            # Not an IP address, it's a hostname - that's fine
            pass

        # Block localhost variants
        if hostname.lower() in ("localhost", "127.0.0.1", "::1", "0.0.0.0"):  # noqa: S104
            return None

        return url
    except (
        ValueError,
        UnicodeError,
    ):  # RZ-26-01 + RZ-22-01: narrowed — URL parsing errors
        return None


def strip_control_chars(text: str) -> str:
    """
    Remove control characters from text.

    Args:
        text: Input text

    Returns:
        Text with control characters removed
    """
    if not text:
        return ""
    # Keep line feeds and tabs, remove other control chars
    return re.sub(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]", "", text)


def truncate(text: str, max_length: int, suffix: str = "...") -> str:
    """
    Truncate text to max length with suffix.

    Args:
        text: Input text
        max_length: Maximum length including suffix
        suffix: Suffix to add when truncated

    Returns:
        Truncated text
    """
    max_length = max(max_length, 0)
    if not text or len(text) <= max_length:
        return text
    if max_length <= len(suffix):
        return suffix[:max_length]
    return text[: max_length - len(suffix)] + suffix


def sanitize_optional_text(value: Any) -> str | None:
    """Normalize optional text values to strings."""
    if value is None:
        return None
    if isinstance(value, bytes | bytearray):
        try:
            text = value.decode("utf-8")
        except (
            UnicodeDecodeError,
            ValueError,
        ):  # RZ-22-01: narrowed — bytes decode errors
            text = value.decode("utf-8", "ignore")
    elif isinstance(value, str):
        text = value
    else:
        text = str(value)
    cleaned = strip_control_chars(text)
    return cleaned if cleaned.strip() else None


__all__ = [
    "escape_text_angles",
    "sanitize_email",
    "sanitize_filename",
    "sanitize_html",
    "sanitize_optional_text",
    "sanitize_path",
    "sanitize_rich_text",
    "sanitize_url",
    "strip_control_chars",
    "truncate",
]
