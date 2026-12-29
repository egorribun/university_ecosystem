"""Source-bound checks for deployment, API, localization, and matrix docs."""

from __future__ import annotations

import ast
import json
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


def _preflight_check_names(relative_path: str) -> set[str]:
    tree = ast.parse(_read(relative_path), filename=relative_path)
    names: set[str] = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.FunctionDef) and node.name == "default_checks":
            for call in ast.walk(node):
                if not isinstance(call, ast.Call) or not isinstance(
                    call.func, ast.Name
                ):
                    continue
                if (
                    call.func.id == "CheckSpec"
                    and call.args
                    and isinstance(call.args[0], ast.Constant)
                    and isinstance(call.args[0].value, str)
                ):
                    names.add(call.args[0].value)
                elif (
                    call.func.id == "_type_check"
                    and len(call.args) >= 2
                    and isinstance(call.args[1], ast.Constant)
                    and isinstance(call.args[1].value, str)
                ):
                    names.add(call.args[1].value)
    return names


def _rust_exported_functions(relative_path: str) -> set[str]:
    source = _read(relative_path)
    match = re.search(r"fn\s+rust_ext\b[^{]*\{([^}]*)\}", source)
    assert match is not None, f"Missing rust_ext module in {relative_path}"
    names: set[str] = set()
    for raw_name in re.findall(
        r"wrap_pyfunction!\(\s*([A-Za-z0-9_:]+)\s*,", match.group(1)
    ):
        names.add(raw_name.split("::")[-1].removesuffix("_py"))
    return names


def test_localization_doc_matches_offline_shell_and_locale_keys() -> None:
    static_shell = _read("frontend/public/static-shell-i18n.js")
    offline_blocks = re.findall(r"offline:\s*\{[^}]*\}", static_shell, re.DOTALL)
    assert len(offline_blocks) == 2
    for block in offline_blocks:
        lowered = block.lower()
        assert "queued" not in lowered
        assert "sync" not in lowered
        assert "automatically" not in lowered
        assert "очеред" not in lowered
        assert "синхрон" not in lowered
        assert "автоматическ" not in lowered

    en_block = next(b for b in offline_blocks if "Try again" in b)
    assert "This page cannot load without a connection." in en_block
    assert "Schedule and news you've already opened stay available offline." in en_block

    offline_html = _read("frontend/public/offline.html")
    offline_html_lower = offline_html.lower()
    assert "queued" not in offline_html_lower
    assert "sync" not in offline_html_lower
    assert "очеред" not in offline_html_lower
    assert "синхрон" not in offline_html_lower
    assert "автоматическ" not in offline_html_lower
    assert "Эта страница не загрузится без подключения к сети." in offline_html
    assert (
        "Расписание и новости, просмотренные ранее, останутся доступными офлайн."
        in offline_html
    )
    assert "Повторить попытку" in offline_html

    for locale in ("en", "ru"):
        dashboard = json.loads(
            _read(f"frontend/src/i18n/locales/{locale}/dashboard.json")
        )
        assert "subheading" not in dashboard["stories"], locale
        campus_map = json.loads(_read(f"frontend/src/i18n/locales/{locale}/map.json"))
        assert "groundLabel" not in campus_map["campusMap"], locale

    localization_doc = _read("docs/LOCALIZATION.md")
    section = _markdown_section(localization_doc, "## Static shell strings")
    bullets = [_normalize_whitespace(part) for part in re.split(r"\n- ", section)[1:]]
    offline_bullet = next(b for b in bullets if "offline fallback" in b.lower())
    offline_lower = offline_bullet.lower()
    assert "queued" not in offline_lower
    assert "sync automatically" not in offline_lower
    assert "automatically" not in offline_lower
    assert re.search(r"cannot load without a (?:network )?connection", offline_lower)
    assert "previously viewed schedule and news" in offline_lower
    assert "try again" in offline_lower

    assert "stories.subheading" not in localization_doc
    assert "campusMap.groundLabel" not in localization_doc


def test_dependency_cooldown_doc_records_verified_mirror_adoption() -> None:
    mirror_pattern = re.compile(
        r"(?:FROM\s+|from=)(ghcr\.io/egorribun/university_ecosystem/"
        r"alpine-apk-mirror@(sha256:[0-9a-f]{64}))"
    )
    frontend_matches = mirror_pattern.findall(_read("frontend.Dockerfile"))
    caddy_matches = mirror_pattern.findall(_read("services/caddy/Dockerfile"))
    assert frontend_matches
    assert caddy_matches
    digests = {digest for _, digest in (*frontend_matches, *caddy_matches)}
    assert len(digests) == 1
    mirror_digest = next(iter(digests))

    section = _markdown_section(
        _read("docs/DEPENDENCY_COOLDOWN_EMERGENCY.md"),
        "## Alpine package withdrawal: verified mirror, 2026-12-19",
    )
    assert "Owner egorribun decided on 2026-12-19" in section
    assert "quality/alpine-apk-mirror.json" in section
    assert "--allow-untrusted" in section
    assert (
        "The Dockerfiles switch to the published image in a later change, "
        "after the first publication." in _normalize_whitespace(section)
    )
    assert mirror_digest in section
    update_paragraph = _find_paragraph(section, mirror_digest)
    assert "frontend.Dockerfile" in update_paragraph
    assert "services/caddy/Dockerfile" in update_paragraph
    assert "alpine-apk-mirror" in update_paragraph


def test_contributing_guide_matches_preflight_rust_budget_and_checklist() -> None:
    contributing = _read("docs/CONTRIBUTING.md")

    preflight_patterns = {
        "frontend-typecheck": r"frontend[^.\n]*typecheck",
        "frontend-lint": r"frontend[^.\n]*lint",
        "frontend-format": r"\bformat\b",
        "frontend-i18n": r"\bi18n\b",
        "message-contract": r"message[- ]contract",
        "backend-typecheck": r"mypy|backend[^.\n]*typecheck",
        "backend-lint": r"ruff|backend[^.\n]*lint",
        "verify-harness": r"harness",
        "ci-check-catalog": r"ci[- ]check[- ]catalog",
        "focused-contract-tests": r"contract[- ]tests|focused[^.\n]*contract",
    }
    assert set(preflight_patterns) == _preflight_check_names(
        "scripts/fast_preflight.py"
    )
    preflight_section = _markdown_section(contributing, "### ⚡ Local Fast Preflight")
    for check_name, pattern in preflight_patterns.items():
        assert re.search(pattern, preflight_section, re.IGNORECASE), check_name

    rust_patterns = {
        "detect_conflicts": r"conflict",
        "get_partition_info": r"get_partition_info",
        "is_partition_expired": r"is_partition_expired",
        "verify_audit_signature": r"hmac",
        "verify_event_chain": r"event[- ]chain|verify_event_chain",
    }
    assert set(rust_patterns) == _rust_exported_functions("native/rust_ext/src/lib.rs")
    rust_section = _markdown_section(
        contributing, "## 🦀 Rust Native Extension (`native/rust_ext`)"
    )
    for export_name, pattern in rust_patterns.items():
        assert re.search(pattern, rust_section, re.IGNORECASE), export_name

    budget_script = _read("frontend/scripts/check-bundle-budget.mjs")
    budget_match = re.search(r"\bmainJsRawKb:\s*(\d+)\b", budget_script)
    assert budget_match is not None
    main_js_raw_kb = budget_match.group(1)
    frontend_section = _markdown_section(
        contributing, "## ⚛️ Frontend Workflow (`frontend/`)"
    )
    assert re.search(
        rf"\b{main_js_raw_kb}\s+KiB\*{{0,2}}\s+raw\b",
        frontend_section,
        re.IGNORECASE,
    )

    makefile = _read("Makefile")
    assert re.search(r"^go-test:", makefile, re.MULTILINE)
    assert (ROOT / "native/rust_ext/Cargo.toml").is_file()
    checklist_section = _markdown_section(
        contributing, "## 🛡️ Pre-push Security Checklist"
    )
    assert re.search(r"\bgo test\b", checklist_section) is None
    assert re.search(r"`cargo test`", checklist_section) is None
    assert "make go-test" in checklist_section
    assert (
        "cargo test --manifest-path native/rust_ext/Cargo.toml "
        "--no-default-features --lib" in checklist_section
    )


def test_api_versioning_doc_matches_feature_flags_and_user_delete_routes() -> None:
    feature_flags = _read("app/api/admin/feature_flags.py")
    assert 'APIRouter(prefix="/feature-flags"' in feature_flags
    assert re.search(r'@router\.get\(\s*"",\s*deprecated=True', feature_flags)
    assert (
        '@router.patch("/{name}", deprecated=True, include_in_schema=False)'
        in feature_flags
    )
    assert "status_code=status.HTTP_405_METHOD_NOT_ALLOWED" in feature_flags

    admin_init = _read("app/api/admin/__init__.py")
    assert 'APIRouter(prefix="/admin"' in admin_init
    assert "router.include_router(feature_flags_router)" in admin_init

    main_tree = ast.parse(_read("app/main.py"), filename="app/main.py")
    assert any(
        isinstance(node, ast.Call)
        and isinstance(node.func, ast.Attribute)
        and isinstance(node.func.value, ast.Name)
        and node.func.value.id == "app"
        and node.func.attr == "include_router"
        and bool(node.args)
        and isinstance(node.args[0], ast.Name)
        and node.args[0].id == "admin_api_router"
        and any(
            kw.arg == "prefix"
            and isinstance(kw.value, ast.Name)
            and kw.value.id == "API_V1_PREFIX"
            for kw in node.keywords
        )
        for node in ast.walk(main_tree)
    )

    public_init = _read("app/api/public/__init__.py")
    assert "router = APIRouter(prefix=API_V1_PREFIX)" in public_init
    assert "router.include_router(users_router)" in public_init

    users_source = _read("app/api/users.py")
    assert 'users_router = APIRouter(prefix="/users"' in users_source
    assert '@users_router.delete("/{user_id}"' in users_source

    openapi = json.loads(_read("tests/contracts/snapshots/api_openapi_v1.json"))
    paths = openapi["paths"]
    assert paths["/api/v1/admin/feature-flags"]["get"]["deprecated"] is True
    assert "/api/v1/admin/feature-flags/{name}" not in paths
    assert "delete" in paths["/api/v1/users/{user_id}"]
    assert "/api/v1/users/{id}" not in paths

    api_doc = _read("docs/api_versioning.md")
    assert "GET /api/v1/admin/feature-flags" in api_doc
    get_paragraph = _find_paragraph(api_doc, "GET /api/v1/admin/feature-flags")
    assert "deprecated" in get_paragraph.lower()
    assert "PATCH /api/v1/admin/feature-flags/{name}" in api_doc
    patch_paragraph = _find_paragraph(
        api_doc, "PATCH /api/v1/admin/feature-flags/{name}"
    )
    assert "include_in_schema=False" in patch_paragraph
    assert "405" in patch_paragraph

    assert "DELETE /api/v1/users/{id}" not in api_doc
    assert "DELETE /api/v1/users/{user_id}" in api_doc


def test_manual_mfa_checklist_matches_email_mfa_flow_and_settings_tab() -> None:
    settings_security = _read("frontend/src/pages/settings/SettingsSecurity.tsx")
    use_email_mfa = _read("frontend/src/pages/settings/hooks/useEmailMfa.ts")
    settings_page = _read("frontend/src/pages/Settings.tsx")
    settings_en = json.loads(_read("frontend/src/i18n/locales/en/settings.json"))

    assert re.search(
        r"emailMfaEnabled\s*\?\s*handleDisableEmailMfa\s*:\s*"
        r"\(\)\s*=>\s*void\s+handleStartEmailMfa\(\)",
        settings_security,
    )
    assert re.search(
        r'emailMfaEnabled\s*\?\s*t\("settings:security\.emailMfa\.disable"\)\s*:\s*'
        r'emailVerified\s*\?\s*t\("settings:security\.emailMfa\.enable"\)\s*:\s*'
        r't\("settings:security\.emailMfa\.verifyEmail"\)',
        settings_security,
    )
    assert (
        "const mode: EmailMfaMode = user?.email_verified_at "
        '? "enablement" : "verification"' in use_email_mfa
    )
    assert (
        'mode === "enablement" ? await startEmailMfaEnablement() '
        ": await startEmailVerification()" in use_email_mfa
    )

    assert 't("settings:page.title")' in settings_page
    assert 't("settings:tabs.security")' in settings_page
    assert 't("settings:security.title")' in settings_security
    expected_path = (
        f"{settings_en['page']['title']} → "
        f"{settings_en['tabs']['security']} → "
        f"{settings_en['security']['title']}"
    )
    assert expected_path == "Settings → Security → Security & MFA"

    checklist = _read("docs/manual-mfa-checklist.md")
    totp_section = _markdown_section(checklist, "## 1. TOTP enrollment")
    email_otp_section = _markdown_section(checklist, "## 2. Email OTP")

    assert "Settings → Security & MFA" not in totp_section
    assert expected_path in totp_section
    assert "start email verification again" not in email_otp_section.lower()
