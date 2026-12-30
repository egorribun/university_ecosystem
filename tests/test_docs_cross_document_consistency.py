"""Operator and security documents agree with the code and with each other.

Each claim below is read from the document and compared with the value the code
defines (AST constants or runtime ``Settings`` defaults), or with the matching claim
in the paired document. A stale default, port or repository path in README,
README.ru, SECURITY, DEPLOY or AGENTS therefore fails this module instead of
surviving until a reviewer spots it.
"""

from __future__ import annotations

import ast
import json
import re
from pathlib import Path

import yaml

from app.core.config import Settings

ROOT = Path(__file__).resolve().parents[1]
_PATH_EXTENSIONS = (
    ".py",
    ".md",
    ".go",
    ".yml",
    ".yaml",
    ".json",
    ".ts",
    ".tsx",
    ".mjs",
    ".sh",
    ".ps1",
    ".sql",
    ".toml",
    ".conf",
    ".rs",
)
_ACCESS_POINT_HEADINGS = ("### 🌐 Access Points", "### 🌐 Точки доступа")
_DOCS_WITH_PATHS = (
    "README.md",
    "README.ru.md",
    "SECURITY.md",
    "AGENTS.md",
    "CONFIGURATION.md",
    "docs/DEPLOY.md",
    "docs/DEPLOY.en.md",
)
_RUNTIME_GENERATED_PATHS = frozenset({".temporal-bootstrap/profile.toml"})


def _text(relative: str) -> str:
    return (ROOT / relative).read_text(encoding="utf-8")


def _module_constants(relative: str) -> dict[str, object]:
    tree = ast.parse(_text(relative), filename=relative)
    constants: dict[str, object] = {}
    for node in tree.body:
        if isinstance(node, ast.Assign) and isinstance(node.value, ast.Constant):
            for target in node.targets:
                if isinstance(target, ast.Name):
                    constants[target.id] = node.value.value
    return constants


def _access_point_block(relative: str, heading: str) -> str:
    lines = _text(relative).splitlines()
    start = next(index for index, line in enumerate(lines) if line.startswith(heading))
    block: list[str] = []
    for line in lines[start + 1 :]:
        if line.startswith("#"):
            break
        block.append(line)
    return "\n".join(block)


def _access_point_endpoints(relative: str, heading: str) -> list[str]:
    block = _access_point_block(relative, heading)
    return sorted(re.findall(r"localhost(?::\d+)?(?:/[^\s)\]`]*)?", block))


def test_security_argon2_parameters_match_the_hasher_constants() -> None:
    constants = _module_constants("app/auth/security.py")
    claimed = re.search(
        r"time cost (\d+), memory (\d+) MiB, parallelism (\d+)", _text("SECURITY.md")
    )

    assert claimed is not None
    assert int(claimed.group(1)) == constants["ARGON2_TIME_COST"]
    assert int(claimed.group(2)) * 1024 == constants["ARGON2_MEMORY_COST_KIB"]
    assert int(claimed.group(3)) == constants["ARGON2_PARALLELISM"]


def test_deploy_guides_state_the_runtime_defaults_of_scanner_and_metrics_settings() -> (
    None
):
    defaults = Settings.model_fields
    expected = {
        "EVENT_FILE_SCANNER_HOST": defaults["event_file_scanner_host"].default,
        "EVENT_FILE_SCANNER_PORT": defaults["event_file_scanner_port"].default,
        "NOTIFICATIONS_WORKER_METRICS_HOST": defaults[
            "notifications_worker_metrics_host"
        ].default,
        "NOTIFICATIONS_WORKER_METRICS_PORT": defaults[
            "notifications_worker_metrics_port"
        ].default,
    }
    scanner_claim = (
        f"`{expected['EVENT_FILE_SCANNER_HOST']}:{expected['EVENT_FILE_SCANNER_PORT']}`"
    )
    metrics_claim = (
        f"`{expected['NOTIFICATIONS_WORKER_METRICS_HOST']}:"
        f"{expected['NOTIFICATIONS_WORKER_METRICS_PORT']}`"
    )

    for relative in ("docs/DEPLOY.md", "docs/DEPLOY.en.md"):
        document = _text(relative)
        assert scanner_claim in document, relative
        assert metrics_claim in document, relative


def test_access_point_endpoints_match_between_the_english_and_russian_readmes() -> None:
    english = _access_point_endpoints("README.md", _ACCESS_POINT_HEADINGS[0])
    russian = _access_point_endpoints("README.ru.md", _ACCESS_POINT_HEADINGS[1])

    assert english
    assert english == russian


def test_readme_access_point_ports_match_full_compose_bindings() -> None:
    source = (
        _text("docker-compose.full.yml").replace("!override", "").replace("!reset", "")
    )
    services = yaml.safe_load(source)["services"]
    documented = (
        set(_access_point_endpoints("README.md", _ACCESS_POINT_HEADINGS[0])),
        set(_access_point_endpoints("README.ru.md", _ACCESS_POINT_HEADINGS[1])),
    )
    for service, target_port, suffix in (
        ("caddy", "80", ""),
        ("backend", "8000", "/api/docs"),
        ("gateway", "8080", ""),
        ("ws-hub", "8081", "/ws"),
        ("grafana", "3000", ""),
        ("prometheus", "9090", ""),
    ):
        mappings = [str(port).split(":") for port in services[service]["ports"]]
        host_ports = [parts[-2] for parts in mappings if parts[-1] == target_port]
        assert len(host_ports) == 1, service
        host_port = host_ports[0]
        endpoint = f"localhost{':' + host_port if host_port != '80' else ''}{suffix}"
        assert all(endpoint in document for document in documented), service


def _repository_path_tokens(document: str) -> set[str]:
    tokens: set[str] = set()
    for match in re.finditer(r"`([^`\s]+)`", document):
        tokens.add(match.group(1))
    for match in re.finditer(r"\]\((?!https?://|mailto:|#)([^)\s]+)\)", document):
        tokens.add(match.group(1))
    paths = set()
    for token in tokens:
        candidate = token.rsplit("=", 1)[-1].split("#", 1)[0]
        if "/" not in candidate or not candidate.endswith(_PATH_EXTENSIONS):
            continue
        if any(marker in candidate for marker in ("*", "{", "<", "$", "://")):
            continue
        paths.add(candidate)
    return paths


def test_repository_paths_named_in_cross_document_guides_exist() -> None:
    assert ".temporal-bootstrap/" in _text(".gitignore")
    missing: list[str] = []
    for relative in _DOCS_WITH_PATHS:
        document_dir = (ROOT / relative).parent
        for candidate in sorted(_repository_path_tokens(_text(relative))):
            if candidate in _RUNTIME_GENERATED_PATHS:
                continue
            # DEPLOY guides name frontend paths relative to the frontend directory.
            bases = (ROOT, document_dir, ROOT / "frontend")
            if not any(
                (base / candidate.removeprefix("./")).exists() for base in bases
            ):
                missing.append(f"{relative}: {candidate}")

    assert missing == []


def test_path_census_detects_a_stale_repository_path() -> None:
    stale = "Run `scripts/does_not_exist.py` before the release."

    assert _repository_path_tokens(stale) == {"scripts/does_not_exist.py"}


def test_adr032_dynamic_scale_from_zero_matches_outbox_postgresql_trigger() -> None:
    lines = _text("docs/adr/ADR-032-keda-autoscale-and-hibernation.md").splitlines()
    heading = "### Dynamic Scale-from-Zero for Queued Workloads"
    start = next(index for index, line in enumerate(lines) if line.strip() == heading)
    paragraph_lines: list[str] = []
    for line in lines[start + 1 :]:
        if not line.strip():
            if paragraph_lines:
                break
            continue
        if line.startswith("#"):
            break
        paragraph_lines.append(line.strip())
    paragraph = " ".join(paragraph_lines)

    scaled_objects = _text(
        "charts/university-ecosystem/templates/keda-scaledobjects.yaml"
    )
    outbox_block = scaled_objects.split(
        "app.kubernetes.io/component: outbox-worker", 1
    )[1].split("---", 1)[0]
    assert "type: postgresql" in outbox_block
    assert "stored_events WHERE processed_at IS NULL" in outbox_block

    assert "stored_events" in paragraph
    assert "processed_at IS NULL" in paragraph
    assert "PostgreSQL" in paragraph
    assert (
        "if an asynchronous message enters NATS JetStream, KEDA activates"
        not in paragraph
    )


def test_mvp_traceability_matrix_scopes_i18n_parity_content_pages_evidence() -> None:
    lines = _text("docs/testing/mvp-traceability-matrix.md").splitlines()
    (row,) = [
        line
        for line in lines
        if line.startswith("| i18n-parity |") and "content pages" in line
    ]
    cells = [cell.strip() for cell in row.strip().strip("|").split("|")]
    evidence = cells[5]

    assert not evidence.startswith("Passed locally on 2026-11-30")
    assert "`content pages` (added 2026-12-22): source-verified, not run" in evidence
    earlier_marker = "Earlier test set (excluding `content pages`)"
    assert earlier_marker in evidence
    earlier_index = evidence.index(earlier_marker)
    for marker in ("2026-11-30", "befd48d66", "6 cases"):
        assert earlier_index < evidence.index(marker)


class _ComposeLoader(yaml.SafeLoader):
    """YAML loader that keeps Docker Compose !override and !reset tags readable."""


def _passthrough_tag(
    loader: yaml.SafeLoader, node: yaml.Node
) -> dict | list | str | None:
    if isinstance(node, yaml.MappingNode):
        return loader.construct_mapping(node, deep=True)
    if isinstance(node, yaml.SequenceNode):
        return loader.construct_sequence(node, deep=True)
    return loader.construct_scalar(node)


_ComposeLoader.add_constructor("!override", _passthrough_tag)
_ComposeLoader.add_constructor("!reset", _passthrough_tag)


def _collapse(text: str) -> str:
    return " ".join(text.split())


def _load_compose(relative: str) -> dict:
    loader = _ComposeLoader(_text(relative))
    try:
        return loader.get_single_data()
    finally:
        loader.dispose()


def _markdown_section(relative: str, heading: str) -> str:
    lines = _text(relative).splitlines()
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


def _function_body(relative: str, signature: str) -> str:
    source = _text(relative)
    start = source.index(signature)
    tail = source[start:]
    following = re.search(r"\n(?:async )?def ", tail[len(signature) :])
    if following is None:
        return tail
    return tail[: len(signature) + following.start()]


def test_deploy_guides_match_jwt_key_startup_and_jwks_consumers() -> None:
    jwt_settings = _text("app/core/config/mixins/jwt_settings.py")
    health = _text("app/api/health.py")
    jwt_branch = health.split("if not jwt_signing_key_available():", maxsplit=1)[
        1
    ].split("try:", maxsplit=1)[0]
    go_compose = _load_compose("docker-compose.go.yml")["services"]

    startup_error_match = re.search(
        r'raise RuntimeError\(\s*f"(Failed to load [A-Z0-9_]+):', jwt_settings
    )
    status_match = re.search(r"HTTP_(\d+)_SERVICE_UNAVAILABLE", jwt_branch)
    assert startup_error_match is not None
    assert status_match is not None
    startup_error = startup_error_match.group(1)
    unavailable_status = status_match.group(1)

    jwks_url = str(go_compose["gateway"]["environment"]["JWKS_ENDPOINT"])
    assert "JWKS_URL" not in go_compose["ws-hub"]["environment"]
    assert go_compose["file-processor"]["environment"]["FP_JWKS_URL"] == jwks_url
    assert "JWT signing key unavailable" in jwt_branch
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

    ru_text = _collapse(_text("docs/DEPLOY.md"))
    en_text = _collapse(_text("docs/DEPLOY.en.md"))
    assert "при старте не обнаруживается" not in ru_text
    assert "каждый аутентифицированный запрос тогда возвращает 500" not in ru_text
    assert "gateway, ws-hub и file-processor читают парный" not in ru_text

    assert "not detected at startup" not in en_text
    assert "every authenticated request then returns 500" not in en_text
    assert "gateway, ws-hub, and file-processor read the matching" not in en_text

    for text in (ru_text, en_text):
        assert jwks_url in text
        assert startup_error in text
        assert unavailable_status in text
        assert re.search(rf"`/health/ready`[^.]*\b{unavailable_status}\b", text)


def test_deploy_guides_keep_notifications_worker_note_in_matching_section() -> None:
    values = yaml.safe_load(_text("charts/university-ecosystem/values.yaml"))
    worker_key = "notificationsWorker"
    assert worker_key in values
    db_url_key = str(values["connections"]["notificationsDatabaseURLKey"])

    template = _text(
        "charts/university-ecosystem/templates/outbox-worker-deployment.yaml"
    )
    worker_block = template.split(
        "{{- if .Values.notificationsWorker.enabled }}", maxsplit=1
    )[1]
    assert ".Values.connections.notificationsDatabaseURLKey" in worker_block
    replicas_match = re.search(r"^\s*replicas:\s*(\d+)\s*$", worker_block, re.MULTILINE)
    strategy_match = re.search(
        r"^\s*strategy:\s*\n\s*type:\s*(\w+)\s*$", worker_block, re.MULTILINE
    )
    assert replicas_match is not None
    assert strategy_match is not None
    replicas = replicas_match.group(1)
    strategy_type = strategy_match.group(1)
    assert replicas == "1"
    assert strategy_type == "Recreate"

    en_env = _markdown_section("docs/DEPLOY.en.md", "## Environment variables")
    en_worker = _markdown_section("docs/DEPLOY.en.md", "## Notifications worker")
    ru_worker = _markdown_section("docs/DEPLOY.md", "## Notifications worker")

    assert worker_key not in en_env
    for section, replica_word in (
        (en_worker, {"1": "one"}[replicas]),
        (ru_worker, {"1": "один"}[replicas]),
    ):
        assert worker_key in section
        assert db_url_key in section
        assert f"`{strategy_type}`" in section
        assert f"{replica_word} pod" in section


def test_deploy_guides_match_web_vitals_vapid_staging_and_rate_limit_dbs() -> None:
    web_vitals = _text("frontend/src/app/webVitals.ts")
    logger = _text("frontend/src/app/logger.ts")
    schema = json.loads(_text("charts/university-ecosystem/values.schema.json"))
    validate = _text("charts/university-ecosystem/templates/validate-config.yaml")
    base_compose = _load_compose("docker-compose.yml")["services"]
    go_compose = _load_compose("docker-compose.go.yml")["services"]

    enable_match = re.search(r"\b(VITE_ENABLE_WEB_VITALS)\b", web_vitals)
    endpoint_match = re.search(r"\b(VITE_WEB_VITALS_ENDPOINT)\b", web_vitals)
    debug_match = re.search(r"\b(logDebug)\s*\(", web_vitals)
    assert enable_match is not None
    assert endpoint_match is not None
    assert debug_match is not None
    enable_var = enable_match.group(1)
    endpoint_var = endpoint_match.group(1)
    debug_fn = debug_match.group(1)
    assert 'env.DEV || env.MODE === "test"' in web_vitals
    dev_guard_match = re.search(
        rf"export function {debug_fn}\b.*?if \((import\.meta\.env\.DEV)\)",
        logger,
        re.DOTALL,
    )
    assert dev_guard_match is not None
    dev_flag = dev_guard_match.group(1).rsplit(".", 1)[-1].lower()
    assert schema["properties"]["webPush"]["properties"]["publicKey"]["pattern"] == (
        "^$|^B[A-Za-z0-9_-]{86}=?$"
    )
    env_match = re.search(
        r'if or \(eq \$environment "(\w+)"\) \(eq \$environment "(\w+)"\)', validate
    )
    secret_match = re.search(
        r"if not \.Values\.(applicationSecrets\.existingSecret)", validate
    )
    assert env_match is not None
    assert secret_match is not None
    release_envs = sorted(env_match.groups())
    assert release_envs == ["production", "staging"]
    existing_secret_key = secret_match.group(1)
    assert (
        'if not (hasPrefix "https://" .Values.backend.config.storageS3EndpointURL)'
        in validate
    )
    assert "if .Values.fileProcessor.config.temporalTLSDisabled" in validate
    assert "if not .Values.gateway.config.grpcUseTLS" in validate
    assert "if .Values.fileProcessor.config.otlpInsecure" in validate

    backend_db = str(
        base_compose["backend"]["environment"]["RATE_LIMIT_STORAGE_URI"]
    ).rsplit("/", 1)[-1]
    gateway_db = str(go_compose["gateway"]["environment"]["REDIS_URL"]).rsplit("/", 1)[
        -1
    ]
    rate_limit_claim = (
        f"(backend `RATE_LIMIT_STORAGE_URI`, DB {backend_db}; "
        f"gateway `REDIS_URL`, DB {gateway_db})"
    )

    ru_raw = _text("docs/DEPLOY.md")
    en_raw = _text("docs/DEPLOY.en.md")
    ru_text = _collapse(ru_raw)
    en_text = _collapse(en_raw)
    assert "без эндпоинта метрики пишутся в консоль" not in ru_text
    assert "metrics go to the console when no endpoint is set" not in en_text

    for relative, raw, text in (
        ("docs/DEPLOY.md", ru_raw, ru_text),
        ("docs/DEPLOY.en.md", en_raw, en_text),
    ):
        assert rate_limit_claim in text, relative
        vitals_bullet = next(
            line for line in raw.splitlines() if f"`{enable_var}=true`" in line
        )
        assert f"`{endpoint_var}`" in vitals_bullet, relative
        assert f"`{debug_fn}`" in vitals_bullet, relative
        assert f"`{enable_var}=false`" in vitals_bullet, relative
        assert dev_flag in vitals_bullet.lower(), relative
        if relative == "docs/DEPLOY.md":
            assert "в production-сборке ничего не выводится в консоль" in vitals_bullet
        else:
            assert (
                "nothing is logged to the console in production builds" in vitals_bullet
            )
        helm_bullet = next(
            line for line in raw.splitlines() if f"`{existing_secret_key}`" in line
        )
        for env_name in release_envs:
            assert env_name in helm_bullet.lower(), f"{relative}: {env_name}"
        helm_lower = helm_bullet.lower()
        assert "plaintext s3" in helm_lower, relative
        for protocol in ("temporal", "grpc", "otlp"):
            assert protocol in helm_lower, f"{relative}: {protocol}"
        reject_word = "отклоняет" if relative == "docs/DEPLOY.md" else "reject"
        assert reject_word in helm_lower, relative
        assert "`webPush.publicKey`" in text, relative


def test_deploy_guides_match_async_smtp_and_event_image_cleanup_metrics() -> None:
    email_task = _text("app/tasks/email.py")
    cleanup = _text("app/services/event_image_cleanup.py")
    metrics_factory = _function_body(
        "app/core/observability.py", "def get_periodic_task_metrics("
    )

    smtp_match = re.search(r"\b(aiosmtplib\.SMTP)\b", email_task)
    assert smtp_match is not None
    smtp_symbol = smtp_match.group(1)
    assert "to_thread" not in email_task

    task_match = re.search(r'get_periodic_task_metrics\("([a-z0-9_]+)"\)', cleanup)
    assert task_match is not None
    task_name = task_match.group(1)
    referenced = set(re.findall(r"_METRICS\.([a-z0-9_]+)\b", cleanup))
    assert len(referenced) == 1
    (incremented,) = referenced
    assert f"_METRICS.{incremented}.inc(" in cleanup
    for attr in ("runs_total", "errors_total", "deleted_total", "duration_seconds"):
        assert f"_{attr}" in metrics_factory
        if attr != incremented:
            assert attr not in cleanup

    ru_text = _collapse(_text("docs/DEPLOY.md"))
    en_text = _collapse(_text("docs/DEPLOY.en.md"))
    assert "публикует только одну" not in ru_text
    assert "exports only one of the `periodic_task_*` metrics" not in en_text
    for text in (ru_text, en_text):
        assert "to_thread" not in text
        assert smtp_symbol in text
        assert f"`{incremented}`" in text
        assert f"periodic_task_{task_name}_{incremented}" in text
    assert f"регистрирует все четыре, но увеличивает только `{incremented}`" in ru_text
    assert (
        f"registers all four `periodic_task_*` metrics, but increments only `{incremented}`"
        in en_text
    )


def test_deploy_guides_match_internal_tls_hops_keys_and_ssr_cache_headers() -> None:
    prod_tls = _load_compose("docker-compose.prod-tls.yml")["services"]
    tls_script = _text("scripts/generate_internal_tls.py")
    server_prod = _text("frontend/scripts/server-prod.mjs")

    assert (
        prod_tls["notifications-worker"]["environment"]["OTEL_EXPORTER_OTLP_ENDPOINT"]
        == "https://tempo:4317"
    )
    for service in ("backend", "outbox-worker", "backup-agent"):
        assert (
            prod_tls[service]["environment"]["STORAGE_S3_ENDPOINT_URL"]
            == "https://minio:9000"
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
        raw = _text(relative)
        text = _collapse(raw)
        tempo_row = next(line for line in raw.splitlines() if "Tempo (OTLP)" in line)
        s3_row = next(line for line in raw.splitlines() if "`object-storage`" in line)
        ssr_line = next(
            line
            for line in raw.splitlines()
            if "frontend/scripts/server-prod.mjs" in line
        )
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
        assert "/fonts/" in ssr_line, relative
        assert "no-store, private, max-age=0" in ssr_line, relative
        assert "no-store, no-cache, must-revalidate, max-age=0" in ssr_line, relative


def test_backup_runbook_lists_all_storage_reference_columns() -> None:
    backup_script = _text("scripts/backup_db.py")
    active_block = backup_script.split(
        "_APPLICATION_STORAGE_REFERENCE_COLUMNS =", maxsplit=1
    )[1].split("_DROPPED_STORAGE_REFERENCE_COLUMNS =", maxsplit=1)[0]
    dropped_block = backup_script.split(
        "_DROPPED_STORAGE_REFERENCE_COLUMNS =", maxsplit=1
    )[1].split("_UNPROCESSED_STORED_EVENT_SOURCE_URL_QUERY =", maxsplit=1)[0]
    pairs = re.findall(
        r'\(\s*"(\w+)",\s*"(\w+)",\s*"SELECT', active_block + dropped_block
    )
    assert len(pairs) == 8

    runbook = _collapse(_text("docs/runbooks/database-backup-restore.md"))
    for table, column in pairs:
        assert f"`{table}.{column}`" in runbook, f"{table}.{column}"


def test_upload_quarantine_runbook_matches_pending_reservation_lease() -> None:
    quarantine = _text("app/services/quarantine.py")
    runbook = _collapse(_text("docs/runbooks/upload-quarantine.md"))

    ttl_match = re.search(
        r"_PENDING_RESERVATION_TTL = timedelta\(minutes=(\d+)\)", quarantine
    )
    deleting_match = re.search(r'row\.status = "([a-z_]+)"', quarantine)
    assert ttl_match is not None
    assert deleting_match is not None
    minutes = ttl_match.group(1)
    deleting_status = deleting_match.group(1)

    assert (
        "Only acknowledged `stored` writes receive automatic TTL expiry." not in runbook
    )
    assert "Ambiguous `pending` writes never expire automatically." not in runbook
    assert f"{minutes}-minute" in runbook
    assert f"`{deleting_status}`" in runbook
    assert "There is no automated pending-release command." in runbook


def test_kind_envoy_runbook_matches_pathless_access_log_format() -> None:
    gateway_class = _text("deploy/kind/edge/00-gateway-class.yaml")
    kind_script = _text("deploy/kind/ue-kind.sh")
    runbook = _collapse(_text("docs/runbooks/kind-envoy-deployment.md"))

    assert '"%REQ(:METHOD)% %PROTOCOL%" "%ROUTE_NAME%"' in gateway_class
    assert 'probe_line=\'"GET HTTP/1.1" "\'' in kind_script
    assert "Envoy logs the WebSocket probe as `GET /ws`" not in runbook
    assert '"GET HTTP/1.1"' in runbook


def test_seaweedfs_cutover_runbook_matches_caddy_storage_status_codes() -> None:
    for caddyfile in ("infrastructure/Caddyfile", "services/caddy/Caddyfile"):
        assert "respond @non_public_storage 404" in _text(caddyfile)
    runbook = _collapse(_text("docs/runbooks/s3-seaweedfs-cutover.md"))
    sentence = next(
        part for part in runbook.split(". ") if "Caddy's `/storage/*` route" in part
    )

    assert "Caddy's `/storage/*` route returns 403, so public media" not in runbook
    assert "404" in sentence
    assert "403" in sentence
    assert "five public prefixes" in sentence


def test_alpine_mirror_runbook_matches_trust_surface_directories() -> None:
    mirror_test = _text("tests/test_alpine_apk_mirror_manifest.py")
    runbook = _collapse(_text("docs/runbooks/alpine-apk-mirror.md"))

    for root_name in (
        "scripts",
        ".github",
        "containers",
        "infrastructure",
        "services",
        "k8s",
    ):
        assert f'"{root_name}"' in mirror_test
        assert f"`{root_name}/`" in runbook
    assert "accepts untrusted packages to appear anywhere." not in runbook


def test_k8s_readme_matches_kyverno_backup_images_and_gateway_preflight_crds() -> None:
    values = yaml.safe_load(_text("charts/university-ecosystem/values.yaml"))
    kyverno = _text("k8s/kyverno/cluster-policies.yaml")
    preflight = _text("scripts/check_gateway_api_prerequisites.sh")
    readme = _collapse(_text("k8s/README.md"))

    assert f"container.image == '{values['backup']['postgresImage']}'" in kyverno
    assert f"container.image == '{values['backup']['s3ClientImage']}'" in kyverno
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
    worker = _text("app/workers/notifications.py")
    constants = _module_constants("app/services/audit_chain_check.py")
    dashboard = _text("docs/observability/grafana-dashboard.json")
    alerts = _text("infrastructure/observability/alerts/audit-chain.yaml")
    readme = _collapse(_text("docs/observability/README.md"))

    metric = constants["METRIC"]
    faulty_metric = constants["FAULTY_METRIC"]
    assert isinstance(metric, str)
    assert isinstance(faulty_metric, str)
    assert "AuditChainCheck(registry=metrics.registry)" in worker
    assert "exports its scheduler metrics only." not in readme
    assert "scheduler and audit-chain metrics only." in readme
    for name in (metric, faulty_metric):
        assert name in dashboard
        assert name in alerts
        assert f"`{name}`" in readme


def test_external_secrets_readme_matches_smtp_password_host_and_user_guard() -> None:
    helpers = _text("charts/university-ecosystem/templates/_helpers.tpl")
    readme = _collapse(_text("k8s/external-secrets/README.md"))

    assert "{{- if and .Values.smtp.host .Values.smtp.user -}}" in helpers
    assert "`smtp-password` is read only when `smtp.user` is set" not in readme
    assert "when both `smtp.host` and `smtp.user` are set" in readme
