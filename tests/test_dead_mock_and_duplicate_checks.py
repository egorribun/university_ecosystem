"""Static regression checks for orphaned mocks, duplicate tests, and stale checks."""

from __future__ import annotations

import ast
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]

_SCHEDULE_TEST_FILES = (
    "frontend/src/pages/__tests__/Schedule.deleteRollback.test.tsx",
    "frontend/src/pages/__tests__/Schedule.mini-calendar.test.tsx",
    "frontend/src/pages/__tests__/Schedule.otherWeek.test.tsx",
    "frontend/src/pages/__tests__/Schedule.picked-date.test.tsx",
    "frontend/src/pages/__tests__/Schedule.saveAfterSwitch.test.tsx",
    "frontend/src/pages/__tests__/Schedule.scrollOnce.test.tsx",
)


def _read(relative_path: str) -> str:
    return (ROOT / relative_path).read_text(encoding="utf-8")


def _extract_it_bodies(relative_path: str) -> list[tuple[str, str]]:
    source = _read(relative_path)
    cases: list[tuple[str, str]] = []
    pattern = re.compile(r'^\s*it\("([^"]+)",\s*(?:async\s*)?\(\)\s*=>\s*\{', re.M)
    for match in pattern.finditer(source):
        depth = 1
        index = match.end()
        while index < len(source) and depth > 0:
            char = source[index]
            if char == "{":
                depth += 1
            elif char == "}":
                depth -= 1
            index += 1
        assert depth == 0, f"Unbalanced braces in {relative_path}: {match.group(1)}"
        raw_body = source[match.end() : index - 1]
        cleaned = re.sub(r"(?:^|(?<=\s))//.*", "", raw_body, flags=re.M)
        normalized = re.sub(r"\s+", " ", cleaned).strip()
        cases.append((match.group(1), normalized))
    return cases


def _class_names(relative_path: str) -> set[str]:
    tree = ast.parse(_read(relative_path), filename=relative_path)
    return {node.name for node in ast.walk(tree) if isinstance(node, ast.ClassDef)}


def test_schedule_tests_do_not_mock_removed_lesson_notes_hook() -> None:
    assert not (ROOT / "frontend/src/hooks/useLessonNotes.ts").exists()
    for relative_path in _SCHEDULE_TEST_FILES:
        assert 'vi.mock("@/hooks/useLessonNotes"' not in _read(relative_path), (
            relative_path
        )


def test_accessibility_landmark_test_does_not_mock_missing_stories_path() -> None:
    assert not (ROOT / "frontend/src/components/DashboardStories.tsx").exists()
    assert (ROOT / "frontend/src/components/stories/DashboardStories.tsx").exists()
    source = _read("frontend/src/tests/accessibility/skipLink.test.tsx")
    assert 'vi.mock("@/components/DashboardStories"' not in source


def test_loader_lang_and_boot_loader_tests_have_no_duplicate_bodies() -> None:
    for relative_path in (
        "frontend/src/utils/__tests__/loaderLang.test.ts",
        "frontend/src/components/feedback/__tests__/BrandBootLoader.test.tsx",
    ):
        seen: dict[str, str] = {}
        duplicates: list[tuple[str, str]] = []
        for title, body in _extract_it_bodies(relative_path):
            if body in seen:
                duplicates.append((seen[body], title))
            else:
                seen[body] = title
        assert duplicates == [], f"{relative_path}: {duplicates}"


def test_ssr_theme_decoding_test_uses_percent_encoded_cookie() -> None:
    assert "decodeURIComponent(raw)" in _read("frontend/src/ssrAuth.ts")
    bodies = dict(_extract_it_bodies("frontend/src/__tests__/ssrTheme.test.ts"))
    body = bodies["decodes URL-encoded value"]
    assert re.search(r"cookie:\s*\"[^\"]*%[0-9A-Fa-f]{2}[^\"]*\"", body) is not None


def test_webpush_retry_does_not_duplicate_quiet_hours_class() -> None:
    assert "TestIsUserInQuietHours" in _class_names(
        "tests/test_notifications_quiet_hours.py"
    )
    assert "TestIsUserInQuietHours" not in _class_names("tests/test_webpush_retry.py")


def test_notification_config_test_checks_real_nats_url_default() -> None:
    config_source = _read("app/core/config/cache.py")
    assert 'nats_url: str = "nats://127.0.0.1:4222"' in config_source
    assert "nats_servers" not in config_source

    events_test_source = _read("tests/test_events_core_coverage.py")
    assert "nats_servers" not in events_test_source
    tree = ast.parse(events_test_source, filename="tests/test_events_core_coverage.py")
    config_class = next(
        node
        for node in tree.body
        if isinstance(node, ast.ClassDef) and node.name == "TestNotificationConfig"
    )
    method = next(
        node
        for node in config_class.body
        if isinstance(node, ast.FunctionDef) and node.name == "test_default_values"
    )
    assert any(
        isinstance(node, ast.Compare)
        and any(
            isinstance(child, ast.Attribute)
            and isinstance(child.value, ast.Name)
            and child.value.id == "settings"
            and child.attr == "nats_url"
            for child in ast.walk(node)
        )
        for node in ast.walk(method)
    )
