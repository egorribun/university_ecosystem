"""Check repository guides and runbooks against the live source code."""

from __future__ import annotations

import re
import tomllib
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def _read(rel: str) -> str:
    return (ROOT / rel).read_text(encoding="utf-8")


def _collapse(text: str) -> str:
    return " ".join(text.split())


def _line_containing(text: str, marker: str) -> str:
    for line in text.splitlines():
        if marker in line:
            return line
    raise AssertionError(f"Missing line containing: {marker!r}")


def _paragraph_containing(text: str, marker: str) -> str:
    for paragraph in re.split(r"\r?\n\r?\n", text):
        if marker in paragraph:
            return paragraph
    raise AssertionError(f"Missing paragraph containing: {marker!r}")


def _section_between(text: str, start: str, end: str) -> str:
    start_idx = text.index(start)
    end_idx = text.index(end, start_idx + len(start))
    return text[start_idx:end_idx]


def _sentence_matching(text: str, pattern: str) -> str:
    match = re.search(pattern, text)
    assert match is not None, f"Missing sentence matching: {pattern!r}"
    return match.group(0)


def test_readme_ru_matches_go_version_search_scope_postgres_and_temporal_edges() -> (
    None
):
    assert "go 1.27.5" in _read("go.work")

    pyproject = tomllib.loads(_read("pyproject.toml"))
    runtime_deps = pyproject["project"]["dependencies"]
    dev_deps = pyproject["dependency-groups"]["dev"]
    assert not any(dep.startswith("pgvector") for dep in runtime_deps)
    assert any(dep.startswith("pgvector") for dep in dev_deps)

    search_api = _collapse(_read("app/api/search.py"))
    assert "Chats are matched by title and participant names only" in search_api

    config_files = sorted((ROOT / "app" / "core" / "config").rglob("*.py"))
    assert config_files
    assert all(
        "temporal" not in path.read_text(encoding="utf-8").lower()
        for path in config_files
    )
    assert 'mapstructure:"temporal_host"' in _read(
        "services/file-processor/internal/config/config.go"
    )

    readme_ru = _read("README.ru.md")
    readme_ru_collapsed = _collapse(readme_ru)
    assert "Go 1.27" in readme_ru
    assert "Go-1.27" in readme_ru
    assert "Go 1.26" not in readme_ru
    assert "Go-1.26" not in readme_ru
    assert "поиск чатов по названию и участникам" in readme_ru_collapsed
    assert "по новостям, событиям и чатам" not in readme_ru_collapsed
    assert "PostgreSQL 17 + pgvector" not in readme_ru
    assert "PostgreSQL 17, pgvector" not in readme_ru
    assert "FileProc --> Temporal" in readme_ru
    assert "Backend --> Temporal" not in readme_ru


def test_api_examples_and_contributing_match_code() -> None:
    assert '"@zxcvbn-ts/core"' in _read("frontend/src/utils/passwordStrength.ts")

    users_api = _collapse(_read("app/api/users.py"))
    assert 'password_router = APIRouter(prefix="/password"' in users_api
    assert '@password_router.post( "/forgot",' in users_api
    assert "router.include_router(password_router)" in users_api

    public_api = _read("app/api/public/__init__.py")
    assert "router = APIRouter(prefix=API_V1_PREFIX)" in public_api
    assert "router.include_router(users_router)" in public_api
    assert 'API_V1_PREFIX: Final[str] = "/api/v1"' in _read("app/core/versioning.py")

    assert (ROOT / "native/rust_ext/Cargo.toml").exists()
    assert not (ROOT / "Cargo.toml").exists()

    api_examples = _collapse(_read("docs/API_EXAMPLES.md"))
    assert "advisory strength meter" in api_examples
    assert "only the server enforces the strength and breach checks" in api_examples
    assert "only the server runs the strength and breach checks" not in api_examples
    assert "`POST /api/v1/password/forgot`" in api_examples
    assert "and `/password/forgot`" not in api_examples

    contributing = _read("docs/CONTRIBUTING.md")
    expected_cmd = "`uv run maturin develop --manifest-path native/rust_ext/Cargo.toml`"
    assert expected_cmd in contributing
    assert "- `maturin develop`" not in contributing


def test_deploy_guides_match_mfa_shrink_live_proxy_secrets_tls_core_and_headings() -> (
    None
):
    assert "An MFA active key ID did not rotate." in _read(
        ".github/scripts/verify_mfa_key_rotation.py"
    )
    assert "def _configure_live_trusted_proxy_peers(" in _read("scripts/live_stand.py")
    assert "POSTGRES_PASSWORD_FILE: /run/secrets/postgres_password" in _read(
        "docker-compose.prod.yml"
    )

    prod_tls = _read("docker-compose.prod-tls.yml")
    assert "INTERNAL_HMAC_SECRET_FILE:" in prod_tls
    assert "FP_JWKS_URL: http://backend:8000/.well-known/jwks.json" in prod_tls

    assert 'BACKEND_ORIGIN: "http://backend:8000"' in _read("docker-compose.yml")

    for template in (
        "charts/university-ecosystem/templates/partition-maintenance-cronjob.yaml",
        "charts/university-ecosystem/templates/temporal-server.yaml",
    ):
        assert "university-ecosystem.secretVolumeMounts" in _read(template)

    core_optional_match = re.search(
        r"\$CoreOptionalComposeServices = \[string\[\]\]@\((.*?)\)",
        _read("start-docker.ps1"),
        re.DOTALL,
    )
    assert core_optional_match is not None
    core_optional = core_optional_match.group(1)
    assert '"partition-maintenance"' in core_optional
    assert '"docker-log-proxy"' in core_optional

    deploy_ru = _read("docs/DEPLOY.md")
    deploy_ru_c = _collapse(deploy_ru)
    assert (
        "После сужения колец повторите deploy с `rotate-mfa-keys=true`"
        not in deploy_ru_c
    )
    assert (
        "После сужения колец повторите reconciliation, rollout и overlap smoke."
        in deploy_ru_c
    )
    assert "scripts/live_stand.py не обнаруживает адреса proxy" not in deploy_ru_c
    assert "`profile.toml` in `.temporal-bootstrap/`" not in deploy_ru
    assert "### Сборка фронтенда" in deploy_ru
    assert "gateway, ws-hub, frontend и file-processor" in deploy_ru_c
    projected_ru = _collapse(_paragraph_containing(deploy_ru, "как projected files."))
    assert "partition-maintenance CronJob" in projected_ru
    stopped_ru = _sentence_matching(deploy_ru_c, r"Он останавливает[^.]*\.")
    assert "partition-maintenance" in stopped_ru
    assert "docker-log-proxy" in stopped_ru
    hmac_row_ru = _line_containing(deploy_ru, "| `INTERNAL_HMAC_SECRET_SOURCE_FILE` |")
    assert "интерполяции Compose" in hmac_row_ru
    pg_row_ru = _line_containing(deploy_ru, "| `POSTGRES_PASSWORD_SOURCE_FILE`")
    assert "postgres_password" in pg_row_ru

    deploy_en = _read("docs/DEPLOY.en.md")
    deploy_en_c = _collapse(deploy_en)
    assert "scripts/live_stand.py does not discover proxy addresses" not in deploy_en_c
    assert "./start-docker.ps1" not in deploy_en
    assert "### Frontend build" in deploy_en
    assert "gateway, ws-hub, frontend, and file-processor" in deploy_en_c
    projected_en = _collapse(_paragraph_containing(deploy_en, "as projected files."))
    assert "partition-maintenance CronJob" in projected_en
    stopped_en = _sentence_matching(deploy_en_c, r"It stops already-running[^.]*\.")
    assert "partition-maintenance" in stopped_en
    assert "docker-log-proxy" in stopped_en
    hmac_row_en = _line_containing(deploy_en, "| `INTERNAL_HMAC_SECRET_SOURCE_FILE` |")
    assert "Compose interpolation" in hmac_row_en
    pg_row_en = _line_containing(deploy_en, "| `POSTGRES_PASSWORD_SOURCE_FILE`")
    assert "postgres_password" in pg_row_en


def test_runbooks_and_observability_readme_match_sources() -> None:
    migration_path = ROOT / (
        "alembic/versions/202612290005_add_notification_deliveries_created_at_index.py"
    )
    assert migration_path.exists()
    assert 'revision: str = "202612290005"' in migration_path.read_text(
        encoding="utf-8"
    )

    observability_compose = _read("docker-compose.observability.yml")
    assert "GRAFANA_ADMIN_PASSWORD" in observability_compose
    assert "METRICS_BASIC_AUTH_PASSWORD" in observability_compose

    outbox_template = _read(
        "charts/university-ecosystem/templates/outbox-worker-deployment.yaml"
    )
    notifications_section = outbox_template.split("name: notifications-worker", 1)[1]
    assert ".Values.backend.image" in notifications_section

    event_image_cleanup = _read("app/services/event_image_cleanup.py")
    assert "def cleanup_abandoned_event_drafts(" in event_image_cleanup
    assert "def why_references_cannot_be_trusted(" in event_image_cleanup
    assert '"outbox_pending_events_total"' in _read("app/workers/outbox.py")

    audit_chain = _collapse(_read("docs/runbooks/audit-chain.md"))
    assert "at or past revision `202612270030`" in audit_chain
    assert "at revision `202612270030`" not in audit_chain

    backup_restore_raw = _read("docs/runbooks/database-backup-restore.md")
    backup_restore = _collapse(backup_restore_raw)
    assert "(../DEPLOY.en.md)" in backup_restore
    assert "(../DEPLOY.md)" not in backup_restore
    metrics_para = _collapse(
        _paragraph_containing(backup_restore_raw, "METRICS_BASIC_AUTH_PASSWORD")
    )
    assert "GRAFANA_ADMIN_PASSWORD" in metrics_para

    kind_doc = _collapse(_read("docs/runbooks/kind-envoy-deployment.md"))
    assert (
        "The outbox worker and notifications worker reuse the backend image."
        in kind_doc
    )
    assert "The outbox worker reuses the backend image." not in kind_doc

    cutover = _collapse(_read("docs/runbooks/s3-seaweedfs-cutover.md"))
    assert "event-image-retention.md" in cutover
    assert (
        "never-published event drafts without registrations after 24 hours" in cutover
    )
    assert "text or JSON column" in cutover
    assert "row-level security" in cutover
    assert "python -m app.management.reclaim_event_images" in cutover

    observability_readme = _collapse(_read("docs/observability/README.md"))
    assert "outbox_pending_events_total" in observability_readme


def test_testing_guides_match_specs_benchmarks_and_scanner() -> None:
    a11y_public = _read("frontend/tests/e2e/a11y-public.spec.ts")
    assert "public auth card contrast" in a11y_public
    assert "color-contrast" in a11y_public

    activity_neg = _read("frontend/tests/e2e/activity-negative-scope.spec.ts")
    assert "width: 768, height: 1024" in activity_neg
    assert '"dark"' in activity_neg

    admin_stories = _read("frontend/tests/e2e-live/admin-stories-smoke.live.spec.ts")
    assert (
        "admin can review seeded stories through the real admin list" in admin_stories
    )

    register_standard = _read("frontend/tests/e2e-live/register-standard.live.spec.ts")
    assert "ordinary registration at 390px in RU" in register_standard
    assert "ordinary registration at 390px in EN" in register_standard

    capture_bench = _read("scripts/quality/capture_isolated_benchmarks.py")
    assert "-buildvcs=false" in capture_bench
    assert "-test.bench=^" in capture_bench

    i18n_scanner = _collapse(_read("frontend/scripts/i18n-scanner.mjs"))
    ignored_match = re.search(
        r"SCOPE_TRAVERSAL_IGNORED_DIRECTORIES = new Set\(\[(.*?)\]\)",
        i18n_scanner,
    )
    assert ignored_match is not None
    ignored_dirs = ignored_match.group(1)
    for directory in ('"coverage"', '"dist"', '"node_modules"'):
        assert directory in ignored_dirs

    matrix = _read("docs/testing/mvp-traceability-matrix.md")
    assert "a11y-public.spec.ts:311–366" not in matrix
    assert "a11y-public.spec.ts:345–389" in matrix
    assert "a11y-public.spec.ts:398–452" in matrix

    no_goals_row = _line_containing(matrix, "| no-goals-attendance |")
    assert "12 cases" in no_goals_row
    assert "768x1024" in no_goals_row
    assert "light and dark" in no_goals_row

    assert (
        "admin can review seeded active stories through the real admin page"
        not in matrix
    )
    assert "admin can review seeded stories through the real admin list" in matrix
    assert (
        "no live check of the login and registration screens at 390"
        not in _collapse(matrix)
    )

    widths_768 = _collapse(_section_between(matrix, "- **768**:", "- **1024**:"))
    assert "live ordinary registration (`registration-submit`)" in widths_768

    assert "The axe scan excludes contrast rules" not in matrix
    assert "Full-document axe scan excludes" in matrix

    en_live = _collapse(
        _section_between(matrix, "- **EN** (live):", "- **EN** (local browser):")
    )
    assert "registration-submit" in en_live

    perf_baseline = _collapse(_read("docs/testing/performance-regression-baseline.md"))
    assert "go test -mod=readonly -buildvcs=false -c" in perf_baseline
    assert "-test.bench=^<name>$" in perf_baseline

    i18n_gate = _collapse(_read("docs/testing/i18n-gate.md"))
    assert (
        "`coverage`, `dist`, and `node_modules` are also omitted during traversal"
        in i18n_gate
    )


def test_readme_en_matches_go_version_search_scope_postgres_and_temporal_edges() -> (
    None
):
    assert "go 1.27.5" in _read("go.work")

    pyproject = tomllib.loads(_read("pyproject.toml"))
    runtime_deps = pyproject["project"]["dependencies"]
    dev_deps = pyproject["dependency-groups"]["dev"]
    assert not any(dep.startswith("pgvector") for dep in runtime_deps)
    assert any(dep.startswith("pgvector") for dep in dev_deps)

    search_api = _collapse(_read("app/api/search.py"))
    assert "Chats are matched by title and participant names only" in search_api

    config_files = sorted((ROOT / "app" / "core" / "config").rglob("*.py"))
    assert config_files
    assert all(
        "temporal" not in path.read_text(encoding="utf-8").lower()
        for path in config_files
    )
    assert 'mapstructure:"temporal_host"' in _read(
        "services/file-processor/internal/config/config.go"
    )

    readme_en = _read("README.md")
    readme_en_collapsed = _collapse(readme_en)
    assert "Go 1.27" in readme_en
    assert "Go-1.27" in readme_en
    assert "Go 1.26" not in readme_en
    assert "Go-1.26" not in readme_en
    assert "chat search by title and participants" in readme_en_collapsed
    assert "news, events and chats" not in readme_en_collapsed
    assert "PostgreSQL 17 + pgvector" not in readme_en
    assert "PostgreSQL 17, pgvector" not in readme_en
    assert "FileProc --> Temporal" in readme_en
    assert "Backend --> Temporal" not in readme_en


def test_plan_and_status_live_collection_count_matches_spec_files() -> None:
    spec_files = list((ROOT / "frontend" / "tests" / "e2e-live").glob("*.spec.ts"))
    assert len(spec_files) == 71

    for rel in (
        "docs/superpowers/plans/MVP_MASTER_PLAN.md",
        "docs/superpowers/plans/STATUS.md",
    ):
        document = _read(rel)
        assert "268 тестов в 71 файле" in document
        assert "276 тестов в 72 файлах" not in document


def test_restore_drill_docs_match_rto_probe_and_key_path_env() -> None:
    targets = _read("scripts/restore_drill_targets.py")
    assert "JWT_PRIVATE_KEY_PATH" in targets
    assert "DATABASE_URL_FILE" in targets
    assert "SECRET_KEY_FILE" in targets

    checks = _collapse(_read("scripts/restore_drill_checks.py"))
    assert "/health/ready 200" in checks
    assert "first successful read of the restored service" not in checks

    backend_resources = _section_between(
        _section_between(
            _read("charts/university-ecosystem/values.yaml"),
            "\nbackend:\n",
            "\n# Frontend Service",
        ),
        "\n  resources:\n",
        "\n  autoscaling:\n",
    )
    requests_section, limits_section = backend_resources.split("limits:", 1)
    assert "memory: 384Mi" in requests_section
    assert "memory: 768Mi" in limits_section

    runbook = _collapse(_read("docs/runbooks/restore-drill.md"))
    assert "JWT_PRIVATE_KEY_PATH" in runbook
    assert "DATABASE_URL_FILE" in runbook
    assert "SECRET_KEY_FILE" in runbook
    assert "referenced by `*_FILE` environment" not in runbook

    compose_full = _collapse(_read("docker-compose.full.yml"))
    assert "768M matches the Kubernetes memory limit" in compose_full
    assert "768M matches the Kubernetes memory request." not in compose_full
