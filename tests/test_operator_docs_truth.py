"""Operator documents stay aligned with code, charts, Compose files, and scripts."""

from __future__ import annotations

import json
import re
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[1]


def _read(relative: str) -> str:
    return (ROOT / relative).read_text(encoding="utf-8")


def _collapse(text: str) -> str:
    return " ".join(text.split())


def _load_compose(relative: str) -> dict:
    raw = _read(relative).replace("!override", "").replace("!reset", "")
    return yaml.safe_load(raw)


def _markdown_section(relative: str, heading: str) -> str:
    lines = _read(relative).splitlines()
    start = next(index for index, line in enumerate(lines) if line.strip() == heading)
    level = len(lines[start]) - len(lines[start].lstrip("#"))
    body: list[str] = []
    for line in lines[start + 1 :]:
        if line.startswith("#"):
            current = len(line) - len(line.lstrip("#"))
            if current <= level:
                break
        body.append(line)
    return _collapse("\n".join(body))


def test_deploy_guides_match_jwt_key_startup_and_jwks_consumers() -> None:
    jwt_settings = _read("app/core/config/mixins/jwt_settings.py")
    health = _read("app/api/health.py")
    go_compose = _load_compose("docker-compose.go.yml")["services"]

    assert "Failed to load JWT_PRIVATE_KEY_PATH" in jwt_settings
    assert "JWT signing key unavailable" in health
    assert "503" in health
    assert "JWKS_ENDPOINT" in go_compose["gateway"]["environment"]
    assert "JWKS_URL" in go_compose["ws-hub"]["environment"]
    assert any(
        "jwt_rs256.pub.pem" in str(vol)
        for vol in go_compose["file-processor"].get("volumes", [])
    )
    assert not any(
        "jwt_rs256.pub.pem" in str(vol)
        for vol in go_compose["gateway"].get("volumes", [])
    )
    assert not any(
        "jwt_rs256.pub.pem" in str(vol)
        for vol in go_compose["ws-hub"].get("volumes", [])
    )

    for relative in ("docs/DEPLOY.md", "docs/DEPLOY.en.md"):
        text = _collapse(_read(relative))
        assert "not detected at startup" not in text, relative
        assert "every authenticated request then returns 500" not in text, relative
        assert "при старте не обнаруживается" not in text, relative
        assert "каждый аутентифицированный запрос тогда возвращает 500" not in text, (
            relative
        )
        assert "gateway, ws-hub, and file-processor read the matching" not in text, (
            relative
        )
        assert "gateway, ws-hub и file-processor читают парный" not in text, relative
        assert "/.well-known/jwks.json" in text, relative


def test_deploy_guides_keep_notifications_worker_note_in_matching_section() -> None:
    en_env = _markdown_section("docs/DEPLOY.en.md", "## Environment variables")
    en_worker = _markdown_section("docs/DEPLOY.en.md", "## Notifications worker")
    ru_worker = _markdown_section("docs/DEPLOY.md", "## Notifications worker")

    assert "notificationsWorker" not in en_env
    assert "notificationsWorker" in en_worker
    assert "notifications-database-url" in en_worker
    assert "notificationsWorker" in ru_worker
    assert "notifications-database-url" in ru_worker


def test_deploy_guides_match_web_vitals_vapid_staging_and_rate_limit_dbs() -> None:
    web_vitals = _read("frontend/src/app/webVitals.ts")
    logger = _read("frontend/src/app/logger.ts")
    schema = json.loads(_read("charts/university-ecosystem/values.schema.json"))
    validate = _read("charts/university-ecosystem/templates/validate-config.yaml")
    base_compose = _load_compose("docker-compose.yml")["services"]
    go_compose = _load_compose("docker-compose.go.yml")["services"]

    assert 'env.DEV || env.MODE === "test"' in web_vitals
    assert "logDebug" in web_vitals
    assert "import.meta.env.DEV" in logger
    assert schema["properties"]["webPush"]["properties"]["publicKey"]["pattern"] == (
        "^$|^B[A-Za-z0-9_-]{86}=?$"
    )
    assert (
        'if or (eq $environment "production") (eq $environment "staging")' in validate
    )
    assert "/1" in str(base_compose["backend"]["environment"]["RATE_LIMIT_STORAGE_URI"])
    assert "/3" in str(go_compose["gateway"]["environment"]["REDIS_URL"])

    for relative in ("docs/DEPLOY.md", "docs/DEPLOY.en.md"):
        text = _collapse(_read(relative))
        assert "metrics go to the console when no endpoint is set" not in text, relative
        assert "без эндпоинта метрики пишутся в консоль" not in text, relative
        assert "refuses anything but a whole public key" not in text, relative
        assert "отклоняет всё, кроме целого публичного ключа" not in text, relative
        assert re.search(
            r"In staging and production, set `applicationSecrets\.existingSecret`|В staging и production обязательно задайте `applicationSecrets\.existingSecret`",
            text,
        ), relative
        assert re.search(
            r"Staging and production rendering reject plaintext S3|Staging/production-render отклоняет plaintext S3",
            text,
        ), relative
        assert "RATE_LIMIT_STORAGE_URI" in text, relative
        assert "DB 1" in text, relative
        assert "DB 3" in text, relative


def test_deploy_guides_match_async_smtp_and_event_image_cleanup_metrics() -> None:
    email_task = _read("app/tasks/email.py")
    cleanup = _read("app/services/event_image_cleanup.py")
    observability = _read("app/core/observability.py")

    assert "aiosmtplib.SMTP" in email_task
    assert "anyio.to_thread.run_sync" not in email_task
    assert 'get_periodic_task_metrics("event_image_cleanup")' in cleanup
    assert "_METRICS.errors_total.inc()" in cleanup
    assert "_METRICS.runs_total.inc()" not in cleanup
    assert "_METRICS.deleted_total.inc()" not in cleanup
    for suffix in ("runs_total", "errors_total", "deleted_total", "duration_seconds"):
        assert suffix in observability

    for relative in ("docs/DEPLOY.md", "docs/DEPLOY.en.md"):
        text = _collapse(_read(relative))
        assert "anyio.to_thread.run_sync" not in text, relative
        assert "aiosmtplib.SMTP" in text, relative
        assert "exports only one of the `periodic_task_*` metrics" not in text, relative
        assert "публикует только одну" not in text, relative
        assert re.search(
            r"increments only `errors_total`|увеличивает только `errors_total`", text
        ), relative


def test_deploy_guides_match_internal_tls_hops_keys_and_ssr_cache_headers() -> None:
    prod_tls = _load_compose("docker-compose.prod-tls.yml")["services"]
    tls_script = _read("scripts/generate_internal_tls.py")
    server_prod = _read("frontend/scripts/server-prod.mjs")

    assert prod_tls["notifications-worker"]["environment"][
        "OTEL_EXPORTER_OTLP_ENDPOINT"
    ] == ("https://tempo:4317")
    for service in ("backend", "outbox-worker", "backup-agent"):
        assert prod_tls[service]["environment"]["STORAGE_S3_ENDPOINT_URL"] == (
            "https://minio:9000"
        )
    assert "https://minio:9000/status" in " ".join(prod_tls["minio-init"]["command"])
    assert 'ip_addresses=("127.0.0.1",)' in tls_script
    assert "gateway_grpc_client_key" in prod_tls["gateway"]["secrets"]
    assert "gateway_grpc_client_key" not in prod_tls["file-processor"]["secrets"]
    assert "file_processor_grpc_server_key" in prod_tls["file-processor"]["secrets"]
    assert "file_processor_health_client_key" in prod_tls["file-processor"]["secrets"]
    assert '"/fonts/"' in server_prod
    assert '"no-store, private, max-age=0"' in server_prod
    assert '"no-store, no-cache, must-revalidate, max-age=0"' in server_prod

    for relative in ("docs/DEPLOY.md", "docs/DEPLOY.en.md"):
        raw = _read(relative)
        text = _collapse(raw)
        tempo_row = next(line for line in raw.splitlines() if "Tempo (OTLP)" in line)
        s3_row = next(line for line in raw.splitlines() if "`object-storage`" in line)
        assert "notifications-worker" in tempo_row, relative
        for service in ("backend", "outbox-worker", "backup-agent", "minio-init"):
            assert service in s3_row, f"{relative}: S3 row missing {service}"
        assert "127.0.0.1" in s3_row, relative
        assert (
            "gateway-grpc-client.key`, `file-processor-grpc-server.key` and `file-processor-health-client.key` to the gateway and file-processor"
            not in text
        ), relative
        assert (
            "gateway-grpc-client.key`, `file-processor-grpc-server.key` и `file-processor-health-client.key` для gateway и file-processor"
            not in text
        ), relative
        assert "/fonts/" in text, relative
        assert "no-store, private, max-age=0" in text, relative
        assert "no-store, no-cache, must-revalidate, max-age=0" in text, relative


def test_backup_runbook_lists_all_storage_reference_columns() -> None:
    backup_script = _read("scripts/backup_db.py")
    runbook = _collapse(_read("docs/runbooks/database-backup-restore.md"))

    assert '"news_media_assets"' in backup_script
    assert '"storage_url"' in backup_script
    assert "_DROPPED_STORAGE_REFERENCE_COLUMNS" in backup_script
    assert '"user_profiles"' in backup_script
    assert '"cover_url"' in backup_script
    assert "`news_media_assets.storage_url`" in runbook
    assert "`user_profiles.cover_url`" in runbook


def test_upload_quarantine_runbook_matches_pending_reservation_lease() -> None:
    quarantine = _read("app/services/quarantine.py")
    runbook = _collapse(_read("docs/runbooks/upload-quarantine.md"))

    assert "_PENDING_RESERVATION_TTL = timedelta(minutes=15)" in quarantine
    assert (
        "Only acknowledged `stored` writes receive automatic TTL expiry." not in runbook
    )
    assert "Ambiguous `pending` writes never expire automatically." not in runbook
    assert "15-minute" in runbook
    assert "`deleting`" in runbook
    assert "There is no automated pending-release command." in runbook


def test_kind_envoy_runbook_matches_pathless_access_log_format() -> None:
    gateway_class = _read("deploy/kind/edge/00-gateway-class.yaml")
    kind_script = _read("deploy/kind/ue-kind.sh")
    runbook = _collapse(_read("docs/runbooks/kind-envoy-deployment.md"))

    assert '"%REQ(:METHOD)% %PROTOCOL%" "%ROUTE_NAME%"' in gateway_class
    assert 'probe_line=\'"GET HTTP/1.1" "\'' in kind_script
    assert "Envoy logs the WebSocket probe as `GET /ws`" not in runbook
    assert '"GET HTTP/1.1"' in runbook


def test_seaweedfs_cutover_runbook_matches_caddy_storage_status_codes() -> None:
    for caddyfile in ("infrastructure/Caddyfile", "services/caddy/Caddyfile"):
        content = _read(caddyfile)
        assert "respond @non_public_storage 404" in content
    runbook = _collapse(_read("docs/runbooks/s3-seaweedfs-cutover.md"))

    assert "Caddy's `/storage/*` route returns 403, so public media" not in runbook
    assert "404" in runbook
    assert "403" in runbook
    assert "five public prefixes" in runbook


def test_alpine_mirror_runbook_matches_trust_surface_directories() -> None:
    mirror_test = _read("tests/test_alpine_apk_mirror_manifest.py")
    runbook = _collapse(_read("docs/runbooks/alpine-apk-mirror.md"))

    expected_roots = (
        "scripts",
        ".github",
        "containers",
        "infrastructure",
        "services",
        "k8s",
    )
    for root_name in expected_roots:
        assert f'"{root_name}"' in mirror_test
        assert f"`{root_name}/`" in runbook
    assert "accepts untrusted packages to appear anywhere." not in runbook


def test_k8s_readme_matches_kyverno_backup_images_and_gateway_preflight_crds() -> None:
    values = yaml.safe_load(_read("charts/university-ecosystem/values.yaml"))
    kyverno = _read("k8s/kyverno/cluster-policies.yaml")
    preflight = _read("scripts/check_gateway_api_prerequisites.sh")
    readme = _collapse(_read("k8s/README.md"))

    postgres_image = values["backup"]["postgresImage"]
    s3_client_image = values["backup"]["s3ClientImage"]
    assert f"container.image == '{postgres_image}'" in kyverno
    assert f"container.image == '{s3_client_image}'" in kyverno
    assert (
        "require_crd_version backendtrafficpolicies.gateway.envoyproxy.io v1alpha1"
        in preflight
    )
    assert "`backup.postgresImage`" in readme
    assert "`backup.s3ClientImage`" in readme
    assert "`BackendTrafficPolicy`" in readme


def test_observability_readme_matches_notifications_worker_and_audit_chain_metrics() -> (
    None
):
    worker = _read("app/workers/notifications.py")
    check_module = _read("app/services/audit_chain_check.py")
    dashboard = _read("docs/observability/grafana-dashboard.json")
    alerts = _read("infrastructure/observability/alerts/audit-chain.yaml")
    readme = _collapse(_read("docs/observability/README.md"))

    assert "AuditChainCheck(registry=metrics.registry)" in worker
    assert 'FAULTY_METRIC = "ue_audit_chain_faulty_chains"' in check_module
    assert "ue_audit_chain_faulty_chains" in dashboard
    assert "ue_audit_chain_faulty_chains" in alerts
    assert "exports its scheduler metrics only." not in readme
    assert "scheduler and audit-chain metrics only." in readme
    assert "`ue_audit_chain_faulty_chains`" in readme


def test_external_secrets_readme_matches_smtp_password_host_and_user_guard() -> None:
    helpers = _read("charts/university-ecosystem/templates/_helpers.tpl")
    readme = _collapse(_read("k8s/external-secrets/README.md"))

    assert "{{- if and .Values.smtp.host .Values.smtp.user -}}" in helpers
    assert "`smtp-password` is read only when `smtp.user` is set" not in readme
    assert "when both `smtp.host` and `smtp.user` are set" in readme
