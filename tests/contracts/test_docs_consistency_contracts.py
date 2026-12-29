"""Source-bound checks for deployment, API, localization, and matrix docs."""

from __future__ import annotations

import ast
import json
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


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


def _cited_titles_for_file(row: str, test_file: str) -> list[str]:
    marker = f"`{test_file}` :: `"
    start = row.find(marker)
    assert start != -1, f"Missing citation for {test_file}"
    segment = row[start + len(marker) :]
    titles: list[str] = []
    first_end = segment.find("`")
    assert first_end != -1, f"Unterminated citation for {test_file}"
    titles.append(segment[:first_end])
    remainder = segment[first_end + 1 :]
    while True:
        continuation = re.match(r"^(?:\s*\([^)]*\))?;\s*`\.\.\. :: ([^`]+)`", remainder)
        if continuation is None:
            break
        titles.append(continuation.group(1))
        remainder = remainder[continuation.end() :]
    return titles


def _vitest_it_titles(relative_path: str) -> set[str]:
    source = _read(relative_path)
    return set(re.findall(r'^\s*it\("([^"]+)"', source, re.MULTILINE))


def _metrics_attribute_chains(relative_path: str) -> set[str]:
    tree = ast.parse(_read(relative_path), filename=relative_path)
    chains: set[str] = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Attribute):
            parts: list[str] = []
            current: ast.AST = node
            while isinstance(current, ast.Attribute):
                parts.append(current.attr)
                current = current.value
            if isinstance(current, ast.Name) and current.id == "_METRICS":
                chains.add(".".join(reversed(parts)))
    return {
        chain
        for chain in chains
        if not any(other.startswith(f"{chain}.") for other in chains)
    }


def _find_paragraph(document: str, marker: str) -> str:
    for paragraph in re.split(r"\n\s*\n", document):
        if marker in paragraph:
            return _normalize_whitespace(paragraph)
    raise AssertionError(f"Missing paragraph containing: {marker}")


def test_deploy_guides_match_startup_jwt_key_failure_behavior() -> None:
    jwt_settings = _read("app/core/config/mixins/jwt_settings.py")
    lifespan = _read("app/core/lifespan.py")

    assert "Failed to load JWT_PRIVATE_KEY_PATH:" in jwt_settings
    assert "if env not in _DEVELOPMENT_ENVIRONMENTS:" in jwt_settings
    assert "settings.jwt_signing_key_registry" in lifespan
    assert "await _prewarm_jwt_public_key_cache()" in lifespan

    en_paragraph = _find_paragraph(_read("docs/DEPLOY.en.md"), "setfacl -m u:10001:r")
    assert "not detected at startup" not in en_paragraph
    assert "every authenticated request then returns 500" not in en_paragraph
    assert "startup" in en_paragraph.lower()
    assert re.search(
        r"\b(fails?|stops?|refuses?|aborts?)\b", en_paragraph, re.IGNORECASE
    )

    ru_paragraph = _find_paragraph(_read("docs/DEPLOY.md"), "setfacl -m u:10001:r")
    assert "при старте не обнаруживается" not in ru_paragraph
    assert "каждый аутентифицированный запрос тогда возвращает 500" not in ru_paragraph
    assert "старт" in ru_paragraph.lower()


def test_deploy_guides_distinguish_event_image_cleanup_metrics() -> None:
    event_cleanup_source = _read("app/services/event_image_cleanup.py")
    privacy_cleanup_source = _read("app/services/privacy_cleanup.py")

    assert 'get_periodic_task_metrics("event_image_cleanup")' in event_cleanup_source
    assert _metrics_attribute_chains("app/services/event_image_cleanup.py") == {
        "errors_total.inc"
    }
    assert 'get_periodic_task_metrics("privacy_cleanup")' in privacy_cleanup_source
    assert "track_execution" in _metrics_attribute_chains(
        "app/services/privacy_cleanup.py"
    )

    cases = (
        (
            "docs/DEPLOY.en.md",
            "### Background task metrics",
            "Each job exposes:",
        ),
        (
            "docs/DEPLOY.md",
            "### Метрики фоновых задач",
            "Для каждой задачи доступны:",
        ),
    )
    for relative_path, heading, blanket_claim in cases:
        section = _markdown_section(_read(relative_path), heading)
        assert "`periodic_task_event_image_cleanup_*`" in section, relative_path
        assert "`periodic_task_privacy_cleanup_*`" in section, relative_path
        assert blanket_claim not in section, relative_path
        clauses = [
            _normalize_whitespace(part)
            for part in re.split(r"(?:\n\s*-\s+|\.\s+)", section)
        ]
        assert any(
            "event_image_cleanup" in clause and "errors_total" in clause
            for clause in clauses
        ), relative_path


def test_api_versioning_policy_uses_versioned_dlq_prefix() -> None:
    internal_init = _read("app/api/internal/__init__.py")
    dlq_source = _read("app/api/dlq.py")

    assert 'APIRouter(prefix="/admin/dlq"' in dlq_source
    assert "router = APIRouter(prefix=API_V1_PREFIX" in internal_init
    assert "router.include_router(dlq_router)" in internal_init
    assert 'f"{API_V1_PREFIX}{dlq_router.prefix}"' in internal_init

    section = _markdown_section(
        _read("docs/api_versioning.md"),
        "## v1 route removal: notification dead-letter queue (2026-12-27)",
    )
    assert re.search(r"(?<!/api/v1)/admin/dlq\b", section) is None
    assert "/api/v1/admin/dlq" in section


def test_localization_doc_scopes_campus_map_to_manifest_shortcuts() -> None:
    manifest = json.loads(_read("frontend/public/manifest.source.json"))
    for locale, expected_shortcut in (("ru", "Карта кампуса"), ("en", "Campus map")):
        entry = manifest["locales"][locale]
        description = entry["description"].lower()
        assert "map" not in description, locale
        assert "карт" not in description, locale
        shortcut_names = {item["name"] for item in entry["shortcuts"]}
        assert expected_shortcut in shortcut_names, locale

    offline_html = _read("frontend/public/offline.html").lower()
    assert re.search(r"\bmap\b", offline_html) is None
    assert "карт" not in offline_html

    static_shell = _read("frontend/public/static-shell-i18n.js")
    for block in re.findall(r"offline:\s*\{[^}]*\}", static_shell, re.DOTALL):
        lowered = block.lower()
        assert re.search(r"\bmap\b", lowered) is None
        assert "карт" not in lowered

    section = _markdown_section(
        _read("docs/LOCALIZATION.md"), "## Static shell strings"
    )
    bullets = [_normalize_whitespace(part) for part in re.split(r"\n- ", section)[1:]]
    offline_bullet = next(b for b in bullets if "offline fallback" in b.lower())
    manifest_bullet = next(b for b in bullets if b.lower().startswith("manifest "))

    assert "campus map" not in offline_bullet.lower()
    clauses = [
        part.strip().lower()
        for part in re.split(r"[;.]", manifest_bullet)
        if part.strip()
    ]
    assert not any(
        "description" in clause and "campus map" in clause for clause in clauses
    )
    assert any("shortcut" in clause and "campus map" in clause for clause in clauses)


def test_traceability_matrix_cites_existing_frontend_test_titles() -> None:
    matrix_lines = _read("docs/testing/mvp-traceability-matrix.md").splitlines()
    stories_row = next(
        line for line in matrix_lines if line.startswith("| stories-avatar-launch |")
    )
    schedule_row = next(
        line for line in matrix_lines if line.startswith("| schedule-views |")
    )

    stories_file = (
        "frontend/src/components/stories/__tests__/DashboardStories.navigation.test.tsx"
    )
    stories_titles = _vitest_it_titles(stories_file)
    for cited in _cited_titles_for_file(stories_row, stories_file):
        assert cited in stories_titles, f"{stories_file}: {cited}"

    schedule_file = (
        "frontend/src/components/schedule/dialogs/__tests__/"
        "EditLessonDialog.branches.test.tsx"
    )
    schedule_titles = _vitest_it_titles(schedule_file)
    for cited in _cited_titles_for_file(schedule_row, schedule_file):
        assert cited in schedule_titles, f"{schedule_file}: {cited}"
