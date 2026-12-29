"""Source-bound alignment checks for operator docs and Helm comments."""

from __future__ import annotations

import ast
import re
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]


def _read(relative_path: str) -> str:
    """Read a UTF-8 file relative to the repository root."""
    return (REPO_ROOT / relative_path).read_text(encoding="utf-8")


def _normalize_whitespace(text: str) -> str:
    """Collapse runs of whitespace to single spaces."""
    return re.sub(r"\s+", " ", text).strip()


def _markdown_section(document: str, heading: str) -> str:
    """Extract the body of a markdown section up to the next heading."""
    pattern = re.compile(rf"^{re.escape(heading)}\s*$", re.MULTILINE)
    match = pattern.search(document)
    assert match is not None, f"Missing heading: {heading}"
    tail = document[match.end() :]
    next_heading = re.search(r"^#{1,3} ", tail, re.MULTILINE)
    return tail[: next_heading.start()] if next_heading else tail


def _find_paragraph(document: str, marker: str) -> str:
    """Return the unique whitespace-normalized paragraph containing marker."""
    matches = [
        _normalize_whitespace(paragraph)
        for paragraph in re.split(r"\n\s*\n", document)
        if marker in paragraph
    ]
    assert len(matches) == 1, (
        f"Expected 1 paragraph with {marker!r}, got {len(matches)}"
    )
    return matches[0]


def _markdown_table_row(document: str, variable: str) -> str:
    """Return the unique markdown table row defining variable."""
    pattern = re.compile(rf"^\| `{re.escape(variable)}` \|.*$", re.MULTILINE)
    matches = pattern.findall(document)
    assert len(matches) == 1, f"Expected 1 table row for {variable}, got {len(matches)}"
    return matches[0]


def _yaml_indented_block(document: str, key: str) -> str:
    """Extract a top-level YAML mapping block starting at key."""
    start = re.search(rf"^{re.escape(key)}:\s*$", document, re.MULTILINE)
    assert start is not None, f"Missing top-level YAML key: {key}"
    tail = document[start.end() :]
    next_key = re.search(r"^[A-Za-z_][A-Za-z0-9_]*:", tail, re.MULTILINE)
    return tail[: next_key.start()] if next_key else tail


def _yaml_comment_above_key(document: str, key_pattern: str) -> str:
    """Return the normalized comment block directly above a unique YAML key line."""
    matches = list(re.finditer(key_pattern, document, re.MULTILINE))
    assert len(matches) == 1, (
        f"Expected 1 match for {key_pattern!r}, got {len(matches)}"
    )
    lines = document[: matches[0].start()].splitlines()
    comments: list[str] = []
    for line in reversed(lines):
        stripped = line.lstrip()
        if stripped.startswith("#"):
            comments.append(stripped[1:].lstrip())
        else:
            break
    assert comments, f"Missing comment block above {key_pattern!r}"
    comments.reverse()
    return _normalize_whitespace(" ".join(comments))


def _tpl_define_block(document: str, name: str) -> str:
    """Extract the body of a named Helm template define block."""
    header = re.search(
        rf'\{{\{{-?\s*define\s+"{re.escape(name)}"\s*-?\}}\}}',
        document,
    )
    assert header is not None, f"Missing Helm define: {name}"
    depth = 1
    body_start = header.end()
    tag_pattern = re.compile(r"\{\{-?\s*(if|range|with|block|end)\b[^}]*-?\}\}")
    for tag in tag_pattern.finditer(document, body_start):
        if tag.group(1) == "end":
            depth -= 1
            if depth == 0:
                return document[body_start : tag.start()]
        else:
            depth += 1
    raise AssertionError(f"Unterminated Helm define: {name}")


def _tpl_comment_above_define(document: str, name: str) -> str:
    """Return the normalized Helm comment directly above a named define block."""
    define_match = re.search(
        rf'\{{\{{-?\s*define\s+"{re.escape(name)}"\s*-?\}}\}}',
        document,
    )
    assert define_match is not None, f"Missing Helm define: {name}"
    prefix = document[: define_match.start()].rstrip()
    assert prefix.endswith("*/}}"), f"Missing comment above Helm define: {name}"
    comment_start = prefix.rfind("{{/*")
    assert comment_start != -1, f"Unterminated comment above Helm define: {name}"
    return _normalize_whitespace(prefix[comment_start + 4 : -4])


def _helm_document_containing(document: str, marker: str) -> str:
    """Return the unique YAML document in a Helm template containing marker."""
    docs = re.split(r"^---\s*$", document, flags=re.MULTILINE)
    matches = [doc for doc in docs if marker in doc]
    assert len(matches) == 1, f"Expected 1 YAML doc with {marker!r}, got {len(matches)}"
    return matches[0]


def _parse_storage_backends() -> set[str]:
    """Parse accepted STORAGE_BACKEND values from app/core/config/storage.py."""
    source = _read("app/core/config/storage.py")
    tree = ast.parse(source, filename="app/core/config/storage.py")
    for node in ast.walk(tree):
        if (
            isinstance(node, ast.If)
            and isinstance(node.test, ast.Compare)
            and isinstance(node.test.left, ast.Name)
            and node.test.left.id == "normalized"
            and len(node.test.ops) == 1
            and isinstance(node.test.ops[0], ast.NotIn)
            and len(node.test.comparators) == 1
            and isinstance(node.test.comparators[0], ast.Set)
        ):
            values = {
                elt.value
                for elt in node.test.comparators[0].elts
                if isinstance(elt, ast.Constant) and isinstance(elt.value, str)
            }
            assert values, "Empty STORAGE_BACKEND allowlist"
            return values
    raise AssertionError("Missing normalized allowlist in app/core/config/storage.py")


def _parse_delivery_smtp_fields() -> tuple[str, ...]:
    """Parse SMTP value fields guarding smtp-password in deliverySecretKeys."""
    helpers = _read("charts/university-ecosystem/templates/_helpers.tpl")
    body = _tpl_define_block(helpers, "university-ecosystem.deliverySecretKeys")
    match = re.search(
        r"\{\{-?\s*if\s+and\s+((?:\.Values\.[A-Za-z0-9.]+\s*)+)-?\}\}\s*"
        r'\{\{-?\s*\$keys\s*=\s*append\s+\$keys\s+"smtp-password"\s*-?\}\}',
        body,
    )
    assert match is not None, "Missing smtp-password guard in deliverySecretKeys"
    fields = tuple(re.findall(r"\.Values\.([A-Za-z0-9.]+)", match.group(1)))
    assert len(fields) == 2, f"Expected 2 SMTP guard fields, got {fields}"
    return fields


def _parse_application_secret_keys() -> set[str]:
    """Resolve fixed and MFA application Secret keys from validate-config and values."""
    validate = _read("charts/university-ecosystem/templates/validate-config.yaml")
    values = _read("charts/university-ecosystem/values.yaml")

    fixed_match = re.search(
        r"\$fixedApplicationSecretKeys\s*:=\s*list\s+(.*?)\s*-?\}\}",
        validate,
        re.DOTALL,
    )
    assert fixed_match is not None, "Missing $fixedApplicationSecretKeys list"
    fixed_keys = set(re.findall(r'"([^"]+)"', fixed_match.group(1)))

    mfa_match = re.search(
        r"\$mfaSecretKeys\s*:=\s*list\s+(.*?)\s*-?\}\}",
        validate,
        re.DOTALL,
    )
    assert mfa_match is not None, "Missing $mfaSecretKeys list"
    mfa_attrs = re.findall(
        r"\.Values\.applicationSecrets\.keys\.([A-Za-z0-9]+)",
        mfa_match.group(1),
    )
    assert mfa_attrs, "Missing MFA key references in $mfaSecretKeys"

    app_secrets_block = _yaml_indented_block(values, "applicationSecrets")
    key_map = dict(
        re.findall(
            r'^\s{4}([A-Za-z0-9]+):\s*"([^"]+)"\s*$',
            app_secrets_block,
            re.MULTILINE,
        )
    )
    missing_attrs = [attr for attr in mfa_attrs if attr not in key_map]
    assert not missing_attrs, f"Unmapped applicationSecrets.keys: {missing_attrs}"
    return fixed_keys | {key_map[attr] for attr in mfa_attrs}


def test_access_token_expire_minutes_matches_validate_config_multiplier() -> None:
    """CONFIGURATION.md must state the exact ACCESS_TOKEN_EXPIRE_MINUTES multiplier."""
    validate = _read("charts/university-ecosystem/templates/validate-config.yaml")
    match = re.search(
        r"mul\s+\(int\s+\.Values\.backend\.config\.accessTokenExpireMinutes\)\s+(\d+)",
        validate,
    )
    assert match is not None, "Missing accessTokenExpireMinutes multiplier"
    multiplier = int(match.group(1))

    row = _markdown_table_row(_read("CONFIGURATION.md"), "ACCESS_TOKEN_EXPIRE_MINUTES")
    assert "at least this many seconds" not in row
    assert f"× {multiplier}" in row or f"* {multiplier}" in row


def test_storage_backend_row_lists_every_accepted_backend() -> None:
    """CONFIGURATION.md must document every backend accepted by StorageSettings."""
    backends = _parse_storage_backends()
    assert "filesystem" in backends

    row = _markdown_table_row(_read("CONFIGURATION.md"), "STORAGE_BACKEND")
    for name in sorted(backends):
        assert f"`{name}`" in row, f"STORAGE_BACKEND row missing `{name}`"


def test_quarantine_retention_row_matches_pending_lease_ttl() -> None:
    """CONFIGURATION.md must describe the bounded pending quarantine lease TTL."""
    quarantine = _read("app/services/quarantine.py")
    match = re.search(
        r"_PENDING_RESERVATION_TTL\s*=\s*timedelta\(minutes=(\d+)\)",
        quarantine,
    )
    assert match is not None, "Missing _PENDING_RESERVATION_TTL definition"
    minutes = int(match.group(1))

    row = _markdown_table_row(
        _read("CONFIGURATION.md"),
        "STORAGE_QUARANTINE_RETENTION_DAYS",
    )
    assert "ambiguous pending writes remain charged" not in row
    assert f"{minutes}-minute lease" in row


def test_ws_hub_metrics_docs_match_prometheus_pod_selector_policy() -> None:
    """Docs and values comments must reflect Prometheus podSelector admission."""
    netpol = _read("charts/university-ecosystem/templates/network-policy.yaml")
    ws_policy = _helm_document_containing(
        netpol,
        "name: {{ .Release.Name }}-ws-hub-policy",
    )
    ingress_section = re.split(r"^  egress:\s*$", ws_policy, flags=re.MULTILINE)[0]
    from_rules = re.split(r"^    - from:\s*$", ingress_section, flags=re.MULTILINE)[1:]
    prom_rules = [
        rule for rule in from_rules if "networkPolicy.prometheus.podSelector" in rule
    ]
    assert len(prom_rules) == 1, "Expected 1 Prometheus ingress rule on ws-hub-policy"
    assert ".Values.wsHub.metrics.port" in prom_rules[0]

    row = _markdown_table_row(_read("CONFIGURATION.md"), "WS_HUB_METRICS_ADDR")
    assert "only the monitoring namespace" not in row
    assert "configured Prometheus pods" in row

    ws_hub_block = _yaml_indented_block(
        _read("charts/university-ecosystem/values.yaml"),
        "wsHub",
    )
    metrics_comment = _yaml_comment_above_key(ws_hub_block, r"^  metrics:\s*$")
    assert "only from the monitoring namespace" not in metrics_comment
    assert "configured Prometheus pods" in metrics_comment


def test_ws_nats_consumer_rows_match_ephemeral_consumer_comment() -> None:
    """WS_NATS consumer rows must match hub.go's ephemeral consumer description."""
    hub_source = _read("services/ws-hub/pkg/hub/hub.go")
    match = re.search(
        r"((?:^//.*\n)+)func \(h \*Hub\) subscribeCacheInvalidation\(",
        hub_source,
        re.MULTILINE,
    )
    assert match is not None, "Missing subscribeCacheInvalidation comment in hub.go"
    hub_comment = _normalize_whitespace(
        " ".join(
            line.removeprefix("//").strip() for line in match.group(1).splitlines()
        )
    )
    assert "ephemeral consumer" in hub_comment

    config_doc = _read("CONFIGURATION.md")
    for variable in ("WS_NATS_ACK_WAIT_SECONDS", "WS_NATS_MAX_DELIVER"):
        row = _markdown_table_row(config_doc, variable)
        assert "durable consumer" not in row
        assert "ephemeral consumer" in row


def test_overlay_paragraph_excludes_gateway_trusted_proxies() -> None:
    """Overlay variables paragraph must not claim Go ignores GATEWAY_TRUSTED_PROXIES."""
    gateway_config = _read("services/gateway/internal/config/config.go")
    assert 'getEnvSlice("GATEWAY_TRUSTED_PROXIES"' in gateway_config

    paragraph = _find_paragraph(
        _read("CONFIGURATION.md"),
        "**Production Compose overlay variables.**",
    )
    assert "not by the Go code" in paragraph
    assert "GATEWAY_TRUSTED_PROXIES" not in paragraph


def test_chart_readme_ws_hub_secret_matches_deployment() -> None:
    """Chart README must name ws-hub-internal-secret, not JWT/internal HMAC keys."""
    ws_deploy = _read("charts/university-ecosystem/templates/ws-hub-deployment.yaml")
    match = re.search(r"\$wsHubSecrets\s*:=\s*list\s+(.*?)\s*-?\}\}", ws_deploy, re.S)
    assert match is not None, "Missing $wsHubSecrets definition"
    ws_hub_secrets = match.group(1)
    assert '"ws-hub-internal-secret"' in ws_hub_secrets
    assert '"jwt-rsa"' not in ws_hub_secrets

    readme = _read("charts/university-ecosystem/README.md")
    assert "JWT/internal HMAC keys" not in " ".join(readme.split())
    paragraph = _find_paragraph(readme, "WS Hub is a first-party Helm workload")
    assert "ws-hub-internal-secret" in paragraph


def test_chart_readme_web_push_names_all_three_workloads() -> None:
    """Web Push paragraph must name API/backend, outbox, and notifications workers."""
    helpers = _read("charts/university-ecosystem/templates/_helpers.tpl")
    delivery_body = _tpl_define_block(
        helpers,
        "university-ecosystem.deliverySecretKeys",
    )
    assert '"vapid-private-key"' in delivery_body

    backend = _read("charts/university-ecosystem/templates/backend-deployment.yaml")
    assert "university-ecosystem.deliverySecretKeys" in backend
    assert "secretVolumeMounts" in backend
    assert "$applicationSecretKeys" in backend

    workers = _read(
        "charts/university-ecosystem/templates/outbox-worker-deployment.yaml"
    )
    outbox_doc = _helm_document_containing(
        workers,
        "app.kubernetes.io/component: outbox-worker",
    )
    assert "university-ecosystem.deliverySecretKeys" in outbox_doc
    assert "secretVolumeMounts" in outbox_doc
    assert "$applicationSecretKeys" in outbox_doc

    notifications_doc = _helm_document_containing(
        workers,
        "app.kubernetes.io/component: notifications-worker",
    )
    assert '"vapid-private-key"' in notifications_doc
    assert "secretVolumeMounts" in notifications_doc
    assert "$applicationSecretKeys" in notifications_doc

    section = _markdown_section(
        _read("charts/university-ecosystem/README.md"),
        "## Mail and Web Push",
    )
    paragraph = _find_paragraph(section, "Web Push is off")
    assert re.search(r"\b(API|backend)\b", paragraph) is not None
    assert "outbox worker" in paragraph.lower()
    assert "notifications worker" in paragraph.lower()


def test_chart_readme_secret_contract_lists_all_application_keys() -> None:
    """Existing Secret contract must list every fixed and MFA application key."""
    expected_keys = _parse_application_secret_keys()
    assert "token-hmac-secret" in expected_keys
    assert "mfa-totp-encryption-keys" in expected_keys

    section = _markdown_section(
        _read("charts/university-ecosystem/README.md"),
        "## Existing Secret contract",
    )
    for key in sorted(expected_keys):
        assert f"`{key}`" in section, f"Existing Secret contract missing `{key}`"


def test_chart_readme_smtp_password_bullet_lists_all_guard_fields() -> None:
    """smtp-password bullet must require every field checked by deliverySecretKeys."""
    required_fields = _parse_delivery_smtp_fields()
    section = _markdown_section(
        _read("charts/university-ecosystem/README.md"),
        "## Existing Secret contract",
    )
    match = re.search(
        r"^- `smtp-password`.*?(?:\n(?=- |\n)|\Z)",
        section,
        re.MULTILINE | re.DOTALL,
    )
    assert match is not None, "Missing smtp-password bullet in Existing Secret contract"
    bullet = _normalize_whitespace(match.group(0))
    smtp_clause = bullet.split("`vapid-private-key`", maxsplit=1)[0]
    for field in required_fields:
        assert f"`{field}`" in smtp_clause, f"smtp-password clause missing `{field}`"


def test_values_and_helpers_comments_match_worker_and_smtp_contracts() -> None:
    """values.yaml and _helpers.tpl comments must match current workload contracts."""
    values = _read("charts/university-ecosystem/values.yaml")
    backend_block = _yaml_indented_block(values, "backend")

    campus_comment = _yaml_comment_above_key(backend_block, r"^    campusTimezone:")
    assert "API and outbox worker" not in campus_comment
    assert "both workers" in campus_comment

    tenant_comment = _yaml_comment_above_key(backend_block, r"^    mvpTenantId:")
    assert "API and outbox worker" not in tenant_comment
    assert "both workers" in tenant_comment

    web_push_comment = _yaml_comment_above_key(values, r"^webPush:\s*$")
    assert "notifications worker" in web_push_comment.lower()

    required_smtp_fields = _parse_delivery_smtp_fields()
    helpers = _read("charts/university-ecosystem/templates/_helpers.tpl")
    delivery_comment = _tpl_comment_above_define(
        helpers,
        "university-ecosystem.deliverySecretKeys",
    )
    for field in required_smtp_fields:
        assert field in delivery_comment, f"deliverySecretKeys comment missing {field}"
