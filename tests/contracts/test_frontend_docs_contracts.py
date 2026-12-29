"""Source-bound checks for frontend architecture and design token docs."""

from __future__ import annotations

import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]


def _read(relative_path: str) -> str:
    return (ROOT / relative_path).read_text(encoding="utf-8")


def _normalize_whitespace(text: str) -> str:
    return re.sub(r"\s+", " ", text).strip()


def _markdown_section(document: str, heading: str) -> str:
    pattern = re.compile(rf"^{re.escape(heading)}\s*$", re.MULTILINE)
    match = pattern.search(document)
    assert match is not None, f"Missing heading: {heading}"
    tail = document[match.end() :]
    next_heading = re.search(r"^#{1,3} ", tail, re.MULTILINE)
    return tail[: next_heading.start()] if next_heading else tail


def _find_paragraph(document: str, marker: str) -> str:
    for paragraph in re.split(r"\n\s*\n", document):
        if marker in paragraph:
            return _normalize_whitespace(paragraph)
    raise AssertionError(f"Missing paragraph containing: {marker}")


def _ts_object_keys(source: str, export_name: str) -> list[str]:
    match = re.search(
        rf"export const {re.escape(export_name)} = \{{(.*?)\}} as const",
        source,
        re.DOTALL,
    )
    assert match is not None, f"Missing export: {export_name}"
    return re.findall(
        r"^\s*([a-zA-Z_$][a-zA-Z0-9_$]*)\s*:",
        match.group(1),
        re.MULTILINE,
    )


def _layered_diagram(readme: str) -> str:
    section = _markdown_section(readme, "## Layered Structure")
    match = re.search(r"```\n(.*?)\n```", section, re.DOTALL)
    assert match is not None, "Missing layered structure diagram"
    return match.group(1)


def test_frontend_readme_scopes_tokens_ts_mirror() -> None:
    tokens_ts = _read("frontend/src/theme/tokens.ts")
    export_names = re.findall(r"^export const (\w+) =", tokens_ts, re.MULTILINE)
    assert export_names == ["breakpoints", "motion"]

    motion_keys = _ts_object_keys(tokens_ts, "motion")
    assert motion_keys
    assert all(key.startswith("duration") for key in motion_keys)

    sync_script = _read("frontend/scripts/sync-tokens.mjs")
    group_names = re.findall(
        r'^\s*name:\s*"([^"]+)",',
        sync_script,
        re.MULTILINE,
    )
    assert group_names == ["breakpoints", "motion"]
    assert "pattern: /^motion-/," in sync_script
    assert 'if (suffix === "stagger-medium") return null' in sync_script

    paragraph = _find_paragraph(_read("frontend/README.md"), "src/theme/tokens.ts")
    lowered = paragraph.lower()
    assert "breakpoints" in lowered
    assert "motion" in lowered
    assert re.search(r"\bdurations?\b", lowered) is not None


def test_tokens_readme_explains_theme_css_and_route_loading() -> None:
    tailwind_css = _read("frontend/src/styles/tailwind.css")
    tailwind_imports = re.findall(
        r'^@import\s+"([^"]+)";',
        tailwind_css,
        re.MULTILINE,
    )
    assert "./theme.css" in tailwind_imports
    assert not any(path.startswith("./tokens/") for path in tailwind_imports)

    theme_css = _read("frontend/src/styles/theme.css")
    theme_imports = re.findall(r'^@import\s+"([^"]+)";', theme_css, re.MULTILINE)
    assert theme_imports == [
        "./tokens/primitives.css",
        "./tokens/semantics.css",
        "./tokens/components.css",
    ]

    intro = _find_paragraph(
        _read("frontend/src/styles/tokens/README.md"),
        "tailwind.css",
    )
    lowered = intro.lower()
    assert "theme.css" in intro
    for sheet in ("primitives.css", "semantics.css", "components.css"):
        assert sheet in intro, sheet
    assert "feature" in lowered
    assert "route" in lowered


def test_tokens_readme_lists_primary_main_under_semantics() -> None:
    semantics_css = _read("frontend/src/styles/tokens/semantics.css")
    tailwind_css = _read("frontend/src/styles/tailwind.css")
    assert re.search(r"^\s*--color-brand\s*:", semantics_css, re.MULTILINE) is None
    assert re.search(r"^\s*--primary-main\s*:", semantics_css, re.MULTILINE) is not None
    assert "--color-brand: var(--primary-main);" in tailwind_css

    diagram = _layered_diagram(_read("frontend/src/styles/tokens/README.md"))
    match = re.search(
        r"^semantics\.css\b.*?(?=^(?:components\.css|scoped tokens)\b|\Z)",
        diagram,
        re.MULTILINE | re.DOTALL,
    )
    assert match is not None, "Missing semantics.css layer entry"
    semantics_entry = match.group(0)
    assert "--color-brand" not in semantics_entry
    assert "--primary-main" in semantics_entry


def test_tokens_readme_separates_components_css_and_notes_empty_events_css() -> None:
    components_css = _read("frontend/src/styles/tokens/components.css")
    events_css = _read("frontend/src/styles/tokens/events.css")
    theme_css = _read("frontend/src/styles/theme.css")
    assert '@import "./tokens/components.css";' in theme_css
    assert ":root {" in components_css
    assert ".dark {" in components_css
    assert re.search(r"\.[a-z-]+-theme\b", components_css) is None
    assert re.findall(r"^\s*--[a-zA-Z0-9-]+\s*:", events_css, re.MULTILINE) == []

    readme = _read("frontend/src/styles/tokens/README.md")
    section = _markdown_section(readme, "## Layered Structure")
    diagram = _layered_diagram(readme)
    scoped_match = re.search(
        r"^scoped tokens\b.*?(?=^[a-z][\w.-]*\.css\b|\Z)",
        diagram,
        re.MULTILINE | re.DOTALL,
    )
    assert scoped_match is not None, "Missing scoped tokens layer entry"
    scoped_block = scoped_match.group(0)
    assert "components.css" not in scoped_block

    outside_scoped = section.replace(scoped_block, "")
    components_notes = re.findall(
        r"components\.css\b.*?(?=\n\s*\n|\n[a-z][\w.-]*(?:\.css|\s+tokens)\b|\n```|\Z)",
        outside_scoped,
        re.DOTALL,
    )
    assert any(
        ":root" in note and ".dark" in note and "theme.css" in note
        for note in components_notes
    )

    events_sentences = [
        _normalize_whitespace(part)
        for part in re.split(r"(?<=[.;])\s+|\n\s*\n", outside_scoped)
        if "events.css" in part
    ]
    assert any(
        re.search(
            r"\bno\s+(?:css\s+)?custom\s+properties\b",
            sentence,
            re.IGNORECASE,
        )
        for sentence in events_sentences
    )


def test_tokens_readme_matches_partials_css_contents() -> None:
    modern_css = _read("frontend/src/styles/partials/_modern-css.css")
    micro_css = _read("frontend/src/styles/partials/_micro-interactions.css")
    assert re.findall(r"@property\s+(--[a-zA-Z0-9-]+)", modern_css) == [
        "--opacity-medium"
    ]
    assert "hover" not in micro_css.lower()
    assert ".input-focus-glow:focus-visible" in micro_css
    assert ".skeleton-morph-" in micro_css
    assert ".refetch-shimmer" in micro_css

    paragraph = _find_paragraph(
        _read("frontend/src/styles/tokens/README.md"),
        "_modern-css.css",
    )
    assert re.search(r"@property`?\s+registrations\b", paragraph, re.IGNORECASE) is None
    assert "@property --opacity-medium" in paragraph
    assert re.search(r"\bhover\b", paragraph, re.IGNORECASE) is None

    lowered = paragraph.lower()
    assert "focus" in lowered
    assert "skeleton-morph" in lowered
    assert "refetch-shimmer" in lowered


def test_tokens_readme_states_no_slate_primitives_remain() -> None:
    primitives_css = _read("frontend/src/styles/tokens/primitives.css")
    semantics_css = _read("frontend/src/styles/tokens/semantics.css")
    assert re.findall(r"--color-slate-[a-z0-9-]+", primitives_css) == []
    assert "--cat-slate-text: var(--color-stone-600);" in semantics_css
    assert "--cat-slate-text: var(--color-graphite-300);" in semantics_css

    palette = _markdown_section(
        _read("frontend/src/styles/tokens/README.md"),
        "## Palette",
    )
    bullets = [_normalize_whitespace(part) for part in re.split(r"\n- ", palette)[1:]]
    slate_bullet = next(bullet for bullet in bullets if "slate" in bullet.lower())
    lowered = slate_bullet.lower()
    assert "primitives remain" not in lowered
    assert re.search(r"\bno\b.*--color-slate-\*", lowered) is not None
    assert "--color-stone-600" in slate_bullet
    assert "--color-graphite-300" in slate_bullet


def test_tokens_readme_matches_ci_token_sync_command() -> None:
    workflow = _read(".github/workflows/reusable-frontend-tests.yml")
    assert "name: Verify token sync" in workflow
    assert (
        re.search(
            r"npm run tokens:sync\s+git diff --exit-code src/theme/tokens\.ts\b",
            workflow,
        )
        is not None
    )

    section = _markdown_section(
        _read("frontend/src/styles/tokens/README.md"),
        "## Sync Workflow",
    )
    assert (
        "`npm run tokens:sync && git diff --exit-code src/theme/tokens.ts`" in section
    )
    assert "`npm run tokens:sync && git diff --exit-code`" not in section


def test_tokens_readme_states_motion_exports_durations_only() -> None:
    tokens_ts = _read("frontend/src/theme/tokens.ts")
    motion_keys = _ts_object_keys(tokens_ts, "motion")
    assert motion_keys
    assert all(key.startswith("duration") for key in motion_keys)
    assert not any("eas" in key.lower() for key in motion_keys)

    section = _markdown_section(
        _read("frontend/src/styles/tokens/README.md"),
        "## Usage Rules",
    )
    match = re.search(
        r"^3\.\s+(.*?)(?=^4\.\s+|\Z)",
        section,
        re.MULTILINE | re.DOTALL,
    )
    assert match is not None, "Missing usage rule 3"
    rule_three = _normalize_whitespace(match.group(1))
    lowered = rule_three.lower()
    assert "durations and easings" not in lowered
    assert "motion" in rule_three
    assert "@/theme/tokens" in rule_three
    assert re.search(r"\b(?:durations\s+only|only\s+durations)\b", lowered) is not None
