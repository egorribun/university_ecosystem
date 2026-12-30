"""Executable contracts for the local Docker launcher and build definitions."""

from __future__ import annotations

import asyncio
import logging
import os
import re
import shlex
import shutil
import subprocess
import sys
from ipaddress import IPv4Address
from pathlib import Path

import pytest
import yaml

from tests.test_helm_staging_contract import _resolved_staging_args


def _find_repo_root() -> Path:
    current = Path(__file__).resolve().parent
    for parent in [current, *current.parents]:
        if (
            parent.name == "candidate"
            and parent.parent.name == "temporal-full-auth-luna"
        ):
            return parent
        if parent.name == "mutants":
            continue
        if (parent / "pyproject.toml").exists() and (parent / "charts").exists():
            return parent
    return Path(__file__).resolve().parents[1]


ROOT = _find_repo_root()
REPOSITORY_ROOT = ROOT
PROMETHEUS_IMAGE = (
    "prom/prometheus:v3.15.0@"
    "sha256:efd719c99d83b060d9daefdcf00360461adf279f45ef5391f8d111892118753e"
)


def _helm_skip_dep_flag(helm: str) -> list[str]:
    try:
        help_out = subprocess.run(  # noqa: S603 - fixed Helm help command
            [helm, "template", "--help"],
            capture_output=True,
            text=True,
            encoding="utf-8",
            check=False,
        ).stdout
        if "--skip-dependency-check" in help_out:
            return ["--skip-dependency-check"]
    except (OSError, subprocess.SubprocessError):
        return []
    return []


def _read(relative_path: str) -> str:
    return (ROOT / relative_path).read_text(encoding="utf-8")


def _compose(relative_path: str) -> dict:
    # Compose's custom sequence tag is meaningful to Docker Compose but not to
    # PyYAML. Removing only the tag preserves the underlying data for contracts.
    return yaml.safe_load(
        _read(relative_path).replace("!override", "").replace("!reset", "")
    )


def _powershell_function(script: str, name: str, next_name: str) -> str:
    start = script.index(f"function {name}")
    end = script.index(f"function {next_name}", start)
    return script[start:end]


def _env_values(relative_path: str) -> dict[str, str]:
    values: dict[str, str] = {}
    for raw_line in _read(relative_path).splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        values[key] = value
    return values


def test_start_script_uses_cryptographic_randomness_for_secrets() -> None:
    script = _read("start-docker.ps1")
    secret_functions = _powershell_function(script, "New-Secret", "Write-Utf8NoBom")

    assert "RandomNumberGenerator" in secret_functions
    assert "Get-Random" not in secret_functions


def test_prepare_only_requires_live_stand_inputs_and_validates_vapid_shape() -> None:
    script = _read("start-docker.ps1")
    parameters = script[script.index("param(") : script.index("$ErrorActionPreference")]
    assert "[switch]$PrepareOnly" in parameters

    validation = script[
        script.index("function Assert-PrepareOnlyLiveInputs") : script.index(
            "function New-Secret"
        )
    ]
    assert "docker-compose.live.yml" in validation
    assert "COMPOSE_PROJECT_NAME" in validation
    assert "ue-live-[0-9a-f]{16}" in validation
    for port_name in (
        "BACKEND",
        "FRONTEND",
        "POSTGRES",
        "GATEWAY",
        "WS_HUB",
        "TEMPORAL_GRPC",
        "TEMPORAL_WEB",
        "GRAFANA",
        "PROMETHEUS",
        "ALLOY",
        "CADDY_HTTP",
        "CADDY_HTTPS",
        "MAILPIT",
    ):
        assert port_name in validation
    assert "LIVE_VAPID_PUBLIC_KEY" in validation
    assert "LIVE_VAPID_PRIVATE_KEY" in validation
    assert "FromBase64String" in validation
    assert "LIVE_BASE_URL" in validation


def test_prepare_only_stops_after_local_configuration_and_skips_docker_startup() -> (
    None
):
    script = _read("start-docker.ps1")
    prerequisite = script[
        script.index("# -- Prerequisite: Docker") : script.index("# -- Handle -Down")
    ]
    assert "if (-not $PrepareOnly)" in prerequisite
    assert "docker info" in prerequisite

    legacy_guard = script[
        script.index(
            "if (-not $PrepareOnly) {\n    Assert-LegacyS3VolumeGuard"
        ) : script.index("# -- Generate secrets")
    ]
    assert "if (-not $PrepareOnly)" in legacy_guard

    configuration = script[
        script.index("# -- Generate secrets") : script.index("# -- Core resource guard")
    ]
    prepare_exit = configuration.index('Write-Ok "Live stand environment prepared')
    prepare_branch = configuration.rfind("if ($PrepareOnly)", 0, prepare_exit)
    assert prepare_branch >= 0
    assert configuration.index("Ensure-ApplicationSecrets") < prepare_branch
    assert configuration.index("Ensure-DockerConfigRevision") < prepare_branch
    assert configuration.index("Write-WorkerEnvironmentFile") < prepare_branch
    assert configuration.index("New-JwtRs256Key") < prepare_branch
    assert configuration.index("New-TemporalServiceToken") < prepare_branch
    assert "New-TemporalServiceToken -NoDockerFallback:$PrepareOnly" in configuration
    assert configuration.index("Assert-PreparedLiveStandConfiguration") < prepare_exit
    assert configuration.index("exit 0", prepare_exit) < len(configuration)

    prepare_only_path = configuration[
        prepare_branch : configuration.index("exit 0", prepare_exit)
    ]
    assert "docker compose" not in prepare_only_path
    assert "migrations" not in prepare_only_path
    assert prepare_exit < script.index("# -- Core resource guard")
    assert prepare_exit < script.index("# -- Build")
    assert prepare_exit < script.index("# -- Start services")


def test_prepare_only_disables_docker_fallback_for_rsa_material() -> None:
    script = _read("start-docker.ps1")
    private_key_function = _powershell_function(
        script, "New-JwtRs256Key", "New-JwtRs256PublicKey"
    )
    public_key_function = _powershell_function(
        script, "New-JwtRs256PublicKey", "ConvertTo-Base64Url"
    )

    assert "[switch]$NoDockerFallback" in private_key_function
    assert "[switch]$NoDockerFallback" in public_key_function
    assert "-not $NoDockerFallback" in private_key_function
    assert "-not $NoDockerFallback" in public_key_function
    assert (
        'New-JwtRs256Key -OutputPath ".secrets/jwt_rs256.pem" '
        "-NoDockerFallback:$PrepareOnly"
    ) in script
    assert (
        'New-JwtRs256PublicKey -PrivateKeyPath ".secrets/jwt_rs256.pem" '
        '-OutputPath ".secrets/jwt_rs256.pub.pem" -NoDockerFallback:$PrepareOnly'
    ) in script


def test_launcher_validates_resolved_compose_config_before_start_without_printing_it() -> (
    None
):
    script = _read("start-docker.ps1")
    validation = _powershell_function(
        script, "Assert-ComposeConfiguration", "Resolve-LiveAcceptanceSelection"
    )
    assert (
        "docker compose @ComposeArgs --env-file $EnvFile config --format json"
        in validation
    )
    assert "2>$null" in validation
    assert "$resolvedComposeModel = Assert-ComposeConfiguration" in script
    assert (
        "$configOutput = @(docker compose @ComposeArgs --env-file $EnvFile "
        "config --format json 2>$null)" in validation
    )
    assert (
        "$composeModel = ($configOutput -join [Environment]::NewLine) "
        "| ConvertFrom-Json -ErrorAction Stop" in validation
    )
    assert "return $composeModel" in validation
    assert "Write-Host" not in validation
    assert "Write-Output" not in validation
    assert "Out-File" not in validation
    owner_validation = _powershell_function(
        script, "Get-VerifiedLiveAcceptanceOwner", "Resolve-OwnedLiveStandStateRoot"
    )
    assert (
        "[string]$env:COMPOSE_PROJECT_NAME -cne "
        "[string]$owner.project_name" in owner_validation
    )

    validation_call = script.rindex(
        "Assert-ComposeConfiguration", 0, script.index("# -- Core resource guard")
    )
    prepare_exit = script.index(
        "exit 0", script.index('Write-Ok "Live stand environment prepared')
    )
    core_guard = script.index("# -- Core resource guard")
    build_start = script.index("# -- Build")
    start_services = script.index("# -- Start services")
    assert prepare_exit < validation_call < core_guard < build_start < start_services

    token_minter = script[
        script.index("function New-TemporalServiceToken") : script.index(
            "function Assert-PreparedLiveStandConfiguration"
        )
    ]
    assert "-not $NoDockerFallback" in token_minter


def test_live_owner_verifier_is_defined_before_its_first_top_level_call() -> None:
    """PowerShell resolves functions at call time while the script body runs.

    The default (worktree) PrepareOnly path verifies the live-stand owner before
    Compose is prepared; with the definition about 1,800 lines later, pwsh failed
    with "The term 'Get-VerifiedLiveAcceptanceOwner' is not recognized".
    """
    script = _read("start-docker.ps1")
    key_path = script.index("function Get-CommonGitOwnerKeyPath {")
    verifier = script.index("function Get-VerifiedLiveAcceptanceOwner {")
    first_call = script.index("$prepareOwner = Get-VerifiedLiveAcceptanceOwner")
    assert key_path < verifier < first_call
    # The PrepareOnly gate still runs after every helper it reaches is defined.
    assert script.index("function Assert-PrepareOnlyLiveInputs {") < script.index(
        "if ($PrepareOnly) { Assert-PrepareOnlyLiveInputs }"
    )
    assert verifier < script.index("if ($PrepareOnly) { Assert-PrepareOnlyLiveInputs }")


def test_managed_compose_volume_preflight_is_read_only_and_owner_scoped() -> None:
    script = _read("start-docker.ps1")
    parameters = script[script.index("param(") : script.index("$ErrorActionPreference")]
    assert "[switch]$AllowExistingOwnedVolumes" in parameters

    preflight = _powershell_function(
        script, "Assert-ManagedComposeVolumeOwnership", "Assert-ComposeConfiguration"
    )
    for contract in (
        "docker volume ls --format",
        "docker volume inspect",
        "com.docker.compose.project",
        "com.docker.compose.volume",
        "AllowExistingOwnedVolumes",
        "PSObject.Properties",
    ):
        assert contract in preflight
    assert "throw" in preflight
    assert "docker volume rm" not in preflight
    assert "docker volume create" not in preflight
    assert "Write-Host" not in preflight

    configuration = _powershell_function(
        script, "Assert-ComposeConfiguration", "Assert-LegacyS3VolumeGuard"
    )
    assert "ConvertFrom-Json" in configuration
    assert "return $composeModel" in configuration
    live_guard = script[
        script.index("if ($AllowExistingOwnedVolumes)") : script.index(
            "function New-Secret"
        )
    ]
    assert '"docker-compose.live.yml"' in live_guard
    assert "COMPOSE_PROJECT_NAME" in live_guard
    assert "ue-live-[0-9a-f]{16}" in live_guard

    config_call = script.rindex(
        "$resolvedComposeModel = Assert-ComposeConfiguration",
        0,
        script.index("# -- Core resource guard"),
    )
    ownership_projection_start = script.index(
        "$ownershipComposeModel = $resolvedComposeModel", config_call
    )
    ownership_projection_end = script.index(
        "Assert-ManagedComposeVolumeOwnership -ComposeModel $ownershipComposeModel",
        ownership_projection_start,
    )
    ownership_projection = script[ownership_projection_start:ownership_projection_end]
    assert "if ($script:LiveAcceptanceCore)" in ownership_projection
    assert "$ownershipComposeModel = Get-LiveAcceptanceVolumeProjection" in (
        ownership_projection
    )
    assert "-ComposeModel $resolvedComposeModel" in ownership_projection
    assert "-SelectedServices $script:LiveAcceptanceServices" in ownership_projection
    ownership_call = ownership_projection_end
    core_guard = script.index("# -- Core resource guard")
    build_start = script.index("# -- Build")
    start_services = script.index("# -- Start services")
    assert (
        config_call
        < ownership_projection_start
        < ownership_call
        < core_guard
        < build_start
        < start_services
    )


def test_launcher_rejects_unowned_default_project_override_before_volume_probe() -> (
    None
):
    script = _read("start-docker.ps1")
    preflight = _powershell_function(
        script, "Assert-ManagedComposeVolumeOwnership", "Assert-ComposeConfiguration"
    )

    guard = 'if (-not $isLiveStand -and $projectName -cne "university_ecosystem")'
    assert guard in preflight
    project_guard = preflight.index(guard)
    volume_inventory = preflight.index("docker volume ls --format")
    assert "$isLiveStand" in preflight
    assert project_guard < volume_inventory


def test_allow_existing_managed_volumes_requires_exact_compose_labels() -> None:
    script = _read("start-docker.ps1")
    preflight = _powershell_function(
        script, "Assert-ManagedComposeVolumeOwnership", "Assert-ComposeConfiguration"
    )
    assert "-cne $projectName" in preflight
    assert "-cne $volume.Key" in preflight
    assert "-not $AllowExistingOwnedVolumes" in preflight
    assert "2>$null" in preflight
    assert "ConvertFrom-Json" in preflight


def test_launcher_uses_the_prometheus_configured_metrics_identity() -> None:
    script = _read("start-docker.ps1")
    metrics_function = _powershell_function(
        script, "Ensure-MetricsEnvironment", "Ensure-ApplicationSecrets"
    )

    assert '$username = "metrics_scraper"' in metrics_function
    assert (
        'Get-EnvEntry -Path $EnvFile -Key "METRICS_BASIC_AUTH_USERNAME"'
        not in metrics_function
    )


def test_launcher_generates_documented_secret_lengths_and_syncs_rs256() -> None:
    script = _read("start-docker.ps1")
    fresh_setup = script[
        script.index("if ($needsEnvDocker -and $needsEnvCompose)") : script.index(
            "# Enable authenticated Prometheus scraping"
        )
    ]

    for variable in (
        "minioPassword",
        "redisPassword",
        "revocationRedisPassword",
        "natsPassword",
        "grafanaPassword",
    ):
        assert re.search(rf"\${variable}\s*=\s*New-Secret -Length 32", fresh_setup)

    compose_env = fresh_setup.split('$composeEnv = @"', 1)[1].split('"@', 1)[0]
    assert "ALGORITHM=RS256" in compose_env
    assert "JWT_PRIVATE_KEY_PATH=.secrets/jwt_rs256.pem" in compose_env
    assert "GRAFANA_ADMIN_USER=admin" in compose_env


def test_launcher_syncs_all_required_compose_variables_from_docker_env() -> None:
    script = _read("start-docker.ps1")
    sync_block = script[
        script.index("$composeSyncKeys = @(") : script.index(
            "# -- Generate RSA-2048 keypair for JWT RS256 signing",
            script.index("$composeSyncKeys = @("),
        )
    ]

    required_keys = {
        "POSTGRES_PASSWORD",
        "MINIO_ROOT_USER",
        "MINIO_ROOT_PASSWORD",
        "NATS_USER",
        "NATS_PASSWORD",
        "SPICEDB_PRESHARED_KEY",
        "WS_HUB_INTERNAL_SECRET",
        "GRAFANA_ADMIN_PASSWORD",
        "REDIS_PASSWORD",
        "REVOCATION_REDIS_PASSWORD",
        "SECRET_KEY",
        "INTERNAL_HMAC_SECRET",
        "METRICS_BASIC_AUTH_PASSWORD",
    }

    assert required_keys <= set(re.findall(r'"([A-Z][A-Z0-9_]+)"', sync_block))
    assert "Get-EnvEntry -Path $EnvFile -Key $key" in sync_block
    assert "Set-EnvEntry -Path $EnvCompose -Key $key -Value $dockerValue" in sync_block
    assert "Required variables are missing or empty" in sync_block


def test_launcher_refuses_equal_cache_and_revocation_redis_passwords() -> None:
    script = _read("start-docker.ps1")
    guard = _powershell_function(
        script, "Assert-IndependentRedisCredentials", "Ensure-JwtEnvironment"
    )

    assert 'Get-EnvEntry -Path $EnvFile -Key "REDIS_PASSWORD"' in guard
    assert 'Get-EnvEntry -Path $EnvFile -Key "REVOCATION_REDIS_PASSWORD"' in guard
    assert "-ceq" in guard
    assert "REDIS_PASSWORD and REVOCATION_REDIS_PASSWORD must differ" in guard
    error_line = next(
        line
        for line in guard.splitlines()
        if "REDIS_PASSWORD and REVOCATION_REDIS_PASSWORD must differ" in line
    )
    assert "$cachePassword" not in error_line
    assert "$revocationPassword" not in error_line

    initialization = script[
        script.index("# Give each application security domain") : script.index(
            "# -- Sync check"
        )
    ]
    assert initialization.index("Ensure-ApplicationSecrets") < initialization.index(
        "Assert-IndependentRedisCredentials"
    )


def test_launcher_generates_a_redacted_worker_environment_file() -> None:
    script = _read("start-docker.ps1")

    assert '$WorkerEnvFile = ".env.docker.workers"' in script
    assert "function Write-WorkerEnvironmentFile" in script
    assert "function Ensure-MfaEmailKeyRings" in script
    assert "REVOCATION_REDIS_(?:URL|PASSWORD)" in script
    assert "MFA_EMAIL_OTP_(?:HMAC_KEYS|ACTIVE_HMAC_KEY_ID)" in script
    assert "MFA_EMAIL_DELIVERY_ACTIVE_KEK_ID" in script
    assert "Write-Utf8NoBom -Path $WorkerEnvFile" in script

    key_ring_setup = _powershell_function(
        script, "Ensure-MfaEmailKeyRings", "Assert-IndependentRedisCredentials"
    )
    for key_name in (
        "MFA_EMAIL_OTP_HMAC_KEYS",
        "MFA_EMAIL_OTP_ACTIVE_HMAC_KEY_ID",
        "MFA_EMAIL_DELIVERY_KEKS",
        "MFA_EMAIL_DELIVERY_ACTIVE_KEK_ID",
    ):
        assert key_name in key_ring_setup
    assert "refusing to replace key material" in key_ring_setup
    assert "foreach ($path in @($EnvFile, $EnvCompose))" in key_ring_setup
    assert "fieldLines.Count -gt 1" in key_ring_setup
    assert "valuesAgree" in key_ring_setup

    worker_setup = _powershell_function(
        script, "Write-WorkerEnvironmentFile", "Ensure-JwtEnvironment"
    )
    assert "MFA_EMAIL_DELIVERY_KEKS" not in worker_setup
    assert "MFA_EMAIL_OTP_(?:HMAC_KEYS|ACTIVE_HMAC_KEY_ID)" in worker_setup
    assert "MFA_EMAIL_DELIVERY_ACTIVE_KEK_ID" in worker_setup

    invocation_start = script.index("# Give each application security domain")
    invocation_end = script.index("# -- Sync check")
    invocation = script[invocation_start:invocation_end]
    assert (
        invocation.index("Ensure-ApplicationSecrets")
        < invocation.index("Ensure-MfaEmailKeyRings")
        < invocation.index("Assert-IndependentRedisCredentials")
        < invocation.index("Ensure-JwtEnvironment")
        < invocation.index("Ensure-DockerConfigRevision")
        < invocation.index("Write-WorkerEnvironmentFile")
    )


def test_backend_image_retries_transient_uv_registry_failures() -> None:
    dockerfile = _read("backend.Dockerfile")

    assert "until uv sync --frozen --no-dev --no-install-project" in dockerfile
    assert 'if [ "$n" -ge 5 ]' in dockerfile
    assert "uv sync failed (network), retry $n/5 in 5s" in dockerfile


def test_backend_disables_uvicorn_access_logging_with_query_strings(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    """The SPIFFE UvicornWorker emits the full ASGI target; keep access logs off."""
    dockerfile = _read("backend.Dockerfile")
    command = dockerfile[dockerfile.index('CMD ["gunicorn"') :]

    assert '"--worker-class", "app.server.spiffe_worker.BackendWorker"' in command
    assert '"--access-logfile"' not in command
    assert '"--error-logfile", "-"' in command

    # Behavioural proof: build the real worker from the gunicorn defaults the
    # image uses (no access logfile) and check that uvicorn.access stays silent.
    if sys.platform == "win32":
        pytest.importorskip("grp", reason="Gunicorn requires the Unix-only grp module.")

    from gunicorn.config import Config
    from gunicorn.glogging import Logger

    from app.server.spiffe_worker import BackendWorker

    access = logging.getLogger("uvicorn.access")
    # gunicorn's Logger and the worker change these loggers and leave gunicorn's
    # non-propagating, where pytest then attaches its capture handlers. Start
    # without handlers, as the server process does, and restore them afterwards.
    for name in (
        "gunicorn.access",
        "gunicorn.error",
        "uvicorn.access",
        "uvicorn.error",
    ):
        logger = logging.getLogger(name)
        monkeypatch.setattr(logger, "handlers", [])
        monkeypatch.setattr(logger, "propagate", logger.propagate)
        monkeypatch.setattr(logger, "level", logger.level)

    cfg = Config()
    assert cfg.accesslog is None
    worker = BackendWorker(0, 1, [], None, 30, cfg, Logger(cfg))
    assert worker.log.access_log.handlers == []
    assert access.handlers == []
    assert access.propagate is False

    access.info('127.0.0.1 - "GET /assets?token=do-not-log HTTP/1.1" 200')
    captured = capsys.readouterr()
    assert "do-not-log" not in captured.out + captured.err


def test_launcher_validates_and_reconciles_existing_rsa_material() -> None:
    script = _read("start-docker.ps1")
    private_key_function = _powershell_function(
        script, "New-JwtRs256Key", "New-JwtRs256PublicKey"
    )
    public_key_function = _powershell_function(
        script, "New-JwtRs256PublicKey", "ConvertTo-Base64Url"
    )

    assert "Test-JwtRs256PrivateKey" in private_key_function
    assert "invalid; regenerating" in private_key_function
    assert "RSA-2048 public key already exists" not in public_key_function
    assert "$existingPublicPem" in public_key_function
    assert "is current (idempotent skip)" in public_key_function


def test_launcher_pins_the_openssl_fallback_image() -> None:
    script = _read("start-docker.ps1")

    assert '$OpenSslFallbackImage = "alpine:3.20@sha256:' in script
    assert "docker run --rm alpine sh" not in script
    assert script.count("$OpenSslFallbackImage sh -c") == 3


def test_launcher_propagates_compose_errors_for_down_and_logs() -> None:
    script = _read("start-docker.ps1")
    down_block = script[script.index("if ($Down)") : script.index("# -- Handle -Logs")]
    logs_block = script[
        script.index("if ($Logs)") : script.index("# -- Generate secrets")
    ]

    for block in (down_block, logs_block):
        assert "$composeExitCode = $LASTEXITCODE" in block
        assert "exit $composeExitCode" in block


def test_temporal_token_claims_are_initialized_and_existing_token_is_validated() -> (
    None
):
    script = _read("start-docker.ps1")
    token_function = _powershell_function(
        script, "New-TemporalServiceToken", "Test-ServiceHttp"
    )

    payload_index = token_function.index("$payloadObj")
    for initialization in (
        "$now = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()",
        "$exp = $now + $ExpirationSeconds",
        '$jti = [Guid]::NewGuid().ToString("N")',
    ):
        assert initialization in token_function
        assert token_function.index(initialization) < payload_index

    assert "Test-TemporalServiceToken" in token_function
    assert "Valid existing Temporal service token" in token_function
    assert "Remove-Item" in token_function


def test_temporal_service_token_grants_the_permissions_the_default_authorizer_requires() -> (
    None
):
    """Temporal's default claim mapper grants roles only from a permissions claim."""
    script = _read("start-docker.ps1")
    minter = _powershell_function(
        script, "New-TemporalServiceToken", "Test-ServiceHttp"
    )
    validator = _powershell_function(
        script, "Test-TemporalServiceToken", "New-TemporalServiceToken"
    )

    payload_start = minter.index("$payloadObj = [PSCustomObject]@{")
    payload = minter[payload_start : minter.index("}", payload_start)]
    assert "permissions = @('default:write')" in payload
    assert "$payload.permissions -isnot [array]" in validator
    assert "$permissions = @($payload.permissions)" in validator
    assert "$permissions.Count -ne 1" in validator
    assert "$permissions[0] -cne 'default:write'" in validator


def test_nightly_gate_mints_a_signed_temporal_service_jwt() -> None:
    workflow = _read(".github/workflows/nightly-full-gate.yml")

    assert '"alg":"RS256"' in workflow
    assert '"aud":"temporal"' in workflow
    assert "openssl dgst -sha256 -sign .secrets/jwt_rs256.pem" in workflow
    assert "nightly-temporal-token" not in workflow


def test_docker_env_example_matches_full_stack_contract() -> None:
    values = _env_values(".env.docker.example")
    required = {
        "POSTGRES_USER",
        "POSTGRES_PASSWORD",
        "POSTGRES_DB",
        "SECRET_KEY",
        "ALGORITHM",
        "JWT_PRIVATE_KEY_PATH",
        "MINIO_ROOT_USER",
        "MINIO_ROOT_PASSWORD",
        "NATS_USER",
        "NATS_PASSWORD",
        "SPICEDB_PRESHARED_KEY",
        "WS_HUB_INTERNAL_SECRET",
        "GRAFANA_ADMIN_USER",
        "GRAFANA_ADMIN_PASSWORD",
        "ENABLE_METRICS_ENDPOINT",
        "METRICS_BASIC_AUTH_USERNAME",
        "METRICS_BASIC_AUTH_PASSWORD",
        "REDIS_PASSWORD",
        "REVOCATION_REDIS_PASSWORD",
        "ENVIRONMENT",
        "VAPID_SUBJECT",
    }

    assert required <= values.keys(), (
        f"missing keys: {sorted(required - values.keys())}"
    )
    assert values["ALGORITHM"] == "RS256"
    assert values["JWT_PRIVATE_KEY_PATH"] == ".secrets/jwt_rs256.pem"
    assert values["ENABLE_METRICS_ENDPOINT"].lower() == "true"
    assert values["METRICS_BASIC_AUTH_USERNAME"] == "metrics_scraper"


def test_all_caddy_configs_expose_the_same_auth_and_websocket_routes() -> None:
    for relative_path in ("services/caddy/Caddyfile", "infrastructure/Caddyfile"):
        caddyfile = _read(relative_path)

        assert "handle /.well-known/*" in caddyfile
        assert "handle /api/*" in caddyfile
        assert "handle /graphql*" not in caddyfile
        assert "handle /ws/ticket" in caddyfile
        assert "handle /ws/chat*" in caddyfile
        assert "rewrite * /ws" in caddyfile
        assert "reverse_proxy gateway:8080" in caddyfile
        assert "reverse_proxy ws-hub:8081" in caddyfile
        frontend_block = caddyfile[caddyfile.index("reverse_proxy frontend:3000 {") :]
        assert "health_uri /healthz" in frontend_block
        assert "health_timeout 20s" in frontend_block
        assert (
            caddyfile.index("handle /ws/ticket")
            < caddyfile.index("handle /ws/chat*")
            < caddyfile.index("handle /ws/*")
        )

    production = _read("services/caddy/Caddyfile")
    api_block = production[
        production.index("handle /api/*") : production.index("handle /ws/ticket")
    ]
    assert re.search(r"health_uri\s+/health(?:\s|$)", api_block)
    assert "health_uri /healthz" not in api_block


def test_storage_initialization_is_compose_managed_and_fail_fast() -> None:
    for relative_path in ("docker-compose.yml", "docker-compose.full.yml"):
        services = _compose(relative_path)["services"]
        init = services["minio-init"]

        # SeaweedFS mini creates the uploads bucket itself (S3_BUCKET); the
        # init service only gates dependants on a reachable S3 API.
        assert init["depends_on"]["minio"]["condition"] == "service_healthy"
        assert init["image"] == services["minio"]["image"]
        assert services["minio"]["environment"]["S3_BUCKET"] == "uploads"
        assert init["command"] == ["wget -qO- http://minio:9000/status >/dev/null"]
        assert "environment" not in init
        assert init["read_only"] is True
        assert services["backend"]["depends_on"]["minio-init"]["condition"] == (
            "service_completed_successfully"
        )

    for relative_path in ("docker-compose.go.yml", "docker-compose.full.yml"):
        file_processor = _compose(relative_path)["services"]["file-processor"]
        assert file_processor["depends_on"]["minio-init"]["condition"] == (
            "service_completed_successfully"
        )

    launcher = _read("start-docker.ps1")
    assert "Ensuring MinIO 'uploads' bucket exists" not in launcher
    assert "docker run --rm --network $network" not in launcher


def test_full_stack_image_volumes_are_owned_or_explicitly_ephemeral() -> None:
    project = _compose("docker-compose.full.yml")
    services = project["services"]

    postgres_init_tmpfs = set(services["postgres-databases-init"].get("tmpfs", []))
    assert "/var/lib/postgresql/data" in postgres_init_tmpfs

    assert services["minio-init"].get("tmpfs") == ["/data"]


def test_compose_wrappers_always_use_the_full_stack_env_file() -> None:
    for relative_path in ("scripts/dc.ps1", "scripts/dc.sh"):
        wrapper = _read(relative_path)
        assert ".env.docker" in wrapper
        assert "--env-file" in wrapper
        assert "docker-compose.full.yml" in wrapper


def test_direct_full_compose_bootstrap_fails_closed_without_launcher_lease() -> None:
    # The wrappers pass through to Compose and do not mint credentials. Their
    # first-run behavior therefore depends on the initializer's no-create binds.
    for wrapper_path in ("scripts/dc.ps1", "scripts/dc.sh"):
        wrapper = (REPOSITORY_ROOT / wrapper_path).read_text(encoding="utf-8")
        assert "docker compose" in wrapper.lower()
        assert "New-TemporalBootstrapProfile" not in wrapper
        assert "temporal operator namespace create" not in wrapper

    for compose_path in ("docker-compose.yml", "docker-compose.full.yml"):
        init = _compose(compose_path)["services"]["temporal-namespace-init"]
        profile = next(
            mount
            for mount in init["volumes"]
            if mount["target"] == "/run/temporal-bootstrap/profile.toml"
        )
        assert profile["bind"]["create_host_path"] is False


def test_start_script_waits_for_the_full_stack_without_auto_removing_containers() -> (
    None
):
    script = _read("start-docker.ps1")
    services_start = script.index("$fullReadiness = [ordered]@{")
    services_end = script.index(
        "\n}\n\nif ($script:LiveAcceptanceCore)", services_start
    )
    services_block = script[services_start:services_end]
    selection_start = script.index(
        "$services = Get-StartupReadinessInventory", services_end
    )
    selection_end = script.index("do {", selection_start)
    selection_block = script[selection_start:selection_end]

    start_services = script[script.index("# -- Start services") : services_start]
    initializer_start = start_services.index("if ($fullTemporalBootstrap) {")
    long_lived_start = start_services.index(
        "\nif ($script:LiveAcceptanceCore) {", initializer_start
    )
    recreate_lines = [
        line.strip() for line in script.splitlines() if "--force-recreate" in line
    ]
    assert recreate_lines == [
        "docker compose @ComposeArgs --env-file $EnvFile up --no-start "
        "--no-deps --no-build --pull never --force-recreate temporal-namespace-init"
    ]
    assert recreate_lines[0] in start_services[initializer_start:long_lived_start]
    assert "--force-recreate" not in start_services[long_lived_start:]
    assert "--remove-orphans" not in start_services
    assert "ps --all" in script
    assert (
        "logs --tail=50 migrations postgres-databases-init minio-init "
        "spicedb-migrate" in script
    )

    critical_services = {
        "postgres",
        "redis",
        "redis-exporter",
        "backend",
        "gateway",
        "minio",
        "temporal",
        "grafana",
        "notifications-worker",
        "prometheus",
        "frontend",
        "nats",
        "outbox-worker",
        "spicedb",
        "ws-hub",
        "caddy",
        "file-processor",
        "loki-healthprobe",
        "tempo-healthprobe",
        "alloy",
    }
    for service in critical_services:
        assert f'service = "{service}"' in services_block, service
    minio = re.search(r"minio\s+= @\{([^\n]+)", services_block)
    assert minio is not None
    assert 'type = "docker"' in minio.group(1)
    assert 'service = "minio"' in minio.group(1)
    for name, endpoint in {
        "grafana": ("GRAFANA", 3000, "/api/health"),
        "prometheus": ("PROMETHEUS", 9090, "/-/healthy"),
        "site": ("CADDY_HTTP", 80, "/login"),
    }.items():
        live_name, default_port, path = endpoint
        entry = re.search(rf"{name}\s+= @\{{([^\n]+)", services_block)
        assert entry is not None, name
        assert 'type = "http"' in entry.group(1), name
        assert (
            f"url = (Get-LocalServiceUrl -Name {live_name} "
            f'-DefaultPort {default_port} -Path "{path}" -ForReadiness)'
        ) in entry.group(1), name

    frontend_entry = re.search(r"frontend\s+= @\{([^\n]+)", services_block)
    assert frontend_entry is not None
    assert 'type = "docker"' in frontend_entry.group(1)
    assert 'service = "frontend"' in frontend_entry.group(1)
    assert "requireHealth = $true" in frontend_entry.group(1)
    site_entry = re.search(r"site\s+= @\{([^\n]+)", services_block)
    assert site_entry is not None
    assert 'type = "http"' in site_entry.group(1)
    assert 'service = "caddy"' in site_entry.group(1)
    assert '-Path "/login"' in site_entry.group(1)
    assert "timeout = 20" in site_entry.group(1)
    assert "$services[$name].requireHealth" in script
    for compose_name in ("docker-compose.yml", "docker-compose.full.yml"):
        frontend = _compose(compose_name)["services"]["frontend"]
        assert frontend["healthcheck"]["test"] == [
            "CMD-SHELL",
            "wget -qO- http://127.0.0.1:3000/healthz >/dev/null || exit 1",
        ]
    assert "-FullReadiness $fullReadiness" in selection_block
    assert "-Core:$Core" in selection_block
    assert "foreach ($name in $services.Keys)" in script[selection_end:]
    assert "Test-ServiceHttp -Url" in script
    assert "-Timeout $requestTimeout" in script


def test_launcher_resolves_readiness_and_prometheus_ports_from_live_map() -> None:
    script = _read("start-docker.ps1")
    assert "function Get-LocalServiceUrl" in script
    url_helper = _powershell_function(
        script, "Get-LocalServiceUrl", "Wait-PrometheusTargets"
    )
    assert '$environmentName = if ($Name -ieq "MAILPIT") {' in url_helper
    assert '"LIVE_MAILPIT_PORT"' in url_helper
    assert '"LIVE_HOST_PORT_$Name"' in url_helper
    assert "[Environment]::GetEnvironmentVariable($environmentName)" in url_helper
    assert "$parsedPort -lt 1024 -or $parsedPort -gt 65535" in script
    assert "[switch]$ForReadiness" in url_helper
    assert "$hostName = if ($ForReadiness) {" in url_helper
    assert '"127.0.0.1"' in url_helper
    assert '"localhost"' in url_helper
    assert 'return "http://$($hostName):$($port)$Path"' in url_helper

    readiness_url_lines = [
        line
        for line in script.splitlines()
        if "Get-LocalServiceUrl" in line
        and (
            "url = (Get-LocalServiceUrl" in line or "-Uri (Get-LocalServiceUrl" in line
        )
    ]
    assert len(readiness_url_lines) == 12
    assert all("-ForReadiness" in line for line in readiness_url_lines)
    displayed_url_lines = [
        line for line in script.splitlines() if "$siteUrl = Get-LocalServiceUrl" in line
    ]
    assert len(displayed_url_lines) == 2
    assert all("-ForReadiness" not in line for line in displayed_url_lines)
    assert "Get-LocalServiceUrl -Name PROMETHEUS -DefaultPort 9090" in script
    assert "Get-LocalServiceUrl -Name GATEWAY -DefaultPort 8080" in script
    assert "Get-LocalServiceUrl -Name FRONTEND" not in script
    assert "Get-LocalServiceUrl -Name WS_HUB -DefaultPort 8083" in script
    assert "Get-LocalServiceUrl -Name CADDY_HTTP -DefaultPort 80" in script
    core_readiness = _powershell_function(
        script,
        "Get-LiveAcceptanceCoreReadinessInventory",
        "Get-StartupReadinessInventory",
    )
    assert (
        'Get-LocalServiceUrl -Name MAILPIT -DefaultPort 8025 -Path "/api/v1/info"'
        in core_readiness
    )
    core_frontend = re.search(r"frontend\s+= @\{([^\n]+)", core_readiness)
    assert core_frontend is not None
    assert 'type = "docker"' in core_frontend.group(1)
    assert "requireHealth = $true" in core_frontend.group(1)
    core_site = re.search(r"site\s+= @\{([^\n]+)", core_readiness)
    assert core_site is not None
    assert 'service = "caddy"' in core_site.group(1)
    assert '-Path "/login"' in core_site.group(1)
    assert "timeout = 20" in core_site.group(1)
    assert "Get-LocalServiceUrl -Name FRONTEND" not in script


def test_launcher_exposes_an_explicit_bounded_core_mode() -> None:
    """The local launcher must offer an opt-in, resource-conscious core stack."""

    script = _read("start-docker.ps1")
    core_start = script.index("$CoreBootstrapServices =")
    core_end = script.index("$CoreOptionalComposeServices =", core_start)
    core_block = script[core_start:core_end]

    assert '[Alias("Lean")]' in script
    assert "[switch]$Core" in script
    assert '"docker-compose.full.yml"' in script

    required_core_services = {
        "postgres",
        "redis",
        "revocation-redis",
        "minio",
        "nats",
        "postgres-databases-init",
        "minio-init",
        "migrations",
        "spicedb-migrate",
        "spicedb",
        "backend",
        "frontend",
        "notifications-worker",
        "outbox-worker",
        "gateway",
        "ws-hub",
        "caddy",
    }
    for service in required_core_services:
        assert f'"{service}"' in core_block, service

    excluded_services = {
        "redis-exporter",
        "temporal",
        "temporal-admin-tools",
        "temporal-namespace-init",
        "grafana",
        "prometheus",
        "tempo",
        "tempo-healthprobe",
        "loki",
        "loki-healthprobe",
        "alloy",
        "file-processor",
    }
    for service in excluded_services:
        assert f'"{service}"' not in core_block, service

    # Full mode remains the default; only the explicit core opt-in scopes the
    # command. Both modes leave orphan cleanup to an ownership-reviewed action.
    assert "if ($Core)" in script
    assert "up -d --no-deps gateway caddy" in script
    assert "up -d $CoreBootstrapServices" in script
    assert "up -d $CoreInitServices" in script
    assert "up -d $coreApplicationServices" in script
    assert "docker compose @ComposeArgs --env-file $EnvFile up -d\n" in script


def test_core_mode_filters_optional_health_probes_and_prometheus_validation() -> None:
    script = _read("start-docker.ps1")

    excluded_start = script.index("$CoreExcludedHealthServices =")
    excluded_end = script.index("# -- Helpers", excluded_start)
    excluded_block = script[excluded_start:excluded_end]
    for service in (
        "redisexporter",
        "temporal",
        "grafana",
        "prometheus",
        "tempo",
        "tempo-healthprobe",
        "loki",
        "loki-healthprobe",
        "alloy",
        "fileprocessor",
    ):
        assert f'"{service}"' in excluded_block, service

    selector_start = script.index("function Get-StartupReadinessInventory")
    selector_end = script.index(
        "\n}\n\nif ($script:LiveAcceptanceCore)", selector_start
    )
    selector = script[selector_start:selector_end]
    assert "if ($LiveAcceptanceCore -and $Core)" in selector
    assert "return $CoreReadiness" in selector
    assert "foreach ($name in $CoreExcludedHealthServices)" in selector
    assert "[void]$FullReadiness.Remove($name)" in selector
    assert "return $FullReadiness" in selector

    core_readiness = _powershell_function(
        script,
        "Get-LiveAcceptanceCoreReadinessInventory",
        "Get-StartupReadinessInventory",
    )
    assert "prometheus = @{" not in core_readiness

    prometheus_start = script.index(
        "if (-not $Core -and -not $script:LiveAcceptanceCore)"
    )
    prometheus_block = script[
        prometheus_start : script.index("# -- Done", prometheus_start)
    ]
    assert "Wait-PrometheusTargets" in prometheus_block
    assert "elseif ($script:LiveAcceptanceCore)" in prometheus_block
    assert (
        "Skipping Prometheus target validation; Prometheus is outside the signed live Core closure."
        in prometheus_block
    )
    assert "Skipping Prometheus target validation in core mode" in prometheus_block


def test_core_mode_is_documented_for_local_resource_constrained_runs() -> None:
    for relative_path in ("docs/DEPLOY.md", "docs/DEPLOY.en.md"):
        document = _read(relative_path)
        assert "start-docker.ps1 -Core" in document
        assert "observability" in document.lower()
        assert "temporal" in document.lower()
        assert "file-processor" in document.lower()


def test_published_ports_allow_only_the_isolated_frontend_on_internal_net() -> None:
    """Keep frontend network isolation and its loopback-only port declaration."""
    for relative_path in ("docker-compose.yml", "docker-compose.full.yml"):
        compose = _compose(relative_path)
        networks = compose["networks"]

        for service_name, service in compose["services"].items():
            if not service.get("ports"):
                continue
            service_networks = service.get("networks", [])
            if service_name == "frontend":
                # The SSR frontend stays on the internal network. This asserts
                # Compose configuration only; it does not test host reachability.
                assert service_networks == ["frontend_net"]
                assert (networks.get("frontend_net") or {}).get("internal") is True
                assert all(
                    isinstance(port, str) and port.startswith("127.0.0.1:")
                    for port in service["ports"]
                ), (relative_path, service_name)
                continue
            assert any(
                not (networks.get(network_name) or {}).get("internal", False)
                for network_name in service_networks
            ), (relative_path, service_name)


def test_base_worker_metrics_are_reachable_only_through_loopback_publish() -> None:
    worker = _compose("docker-compose.yml")["services"]["notifications-worker"]

    # Docker's port forwarding cannot reach a process bound only to the
    # container loopback interface. Bind inside the container on all
    # interfaces, while keeping the published host socket on loopback.
    assert worker["environment"]["NOTIFICATIONS_WORKER_METRICS_HOST"] == "0.0.0.0"  # noqa: S104 - container bind; host port remains loopback-only
    assert "127.0.0.1:9102:9101" in worker["ports"]


@pytest.mark.parametrize("live_overlay", [False, True], ids=["full", "full-live"])
def test_full_worker_metrics_bind_for_internal_prometheus(live_overlay: bool) -> None:
    worker = _compose("docker-compose.full.yml")["services"]["notifications-worker"]
    environment = dict(worker["environment"])
    if live_overlay:
        # Compose merges environment mappings by variable name. Delivery settings
        # in the live overlay must not revert the worker to its loopback default.
        live = _compose("docker-compose.live.yml")["services"]["notifications-worker"]
        environment.update(live.get("environment", {}))

    assert environment.get("NOTIFICATIONS_WORKER_METRICS_HOST") == str(IPv4Address(0))
    assert environment.get("NOTIFICATIONS_WORKER_METRICS_PORT") == "9101"

    prometheus = _compose("infrastructure/observability/prometheus.yml")
    jobs = [
        job
        for job in prometheus["scrape_configs"]
        if job["job_name"] == "notifications-worker"
    ]
    assert len(jobs) == 1
    assert jobs[0]["static_configs"] == [{"targets": ["notifications-worker:9101"]}]
    assert jobs[0].get("scheme", "http") == "http"
    assert jobs[0].get("metrics_path", "/metrics") == "/metrics"


@pytest.mark.parametrize("live_overlay", [False, True], ids=["full", "full-live"])
def test_full_worker_monitor_stays_on_unpublished_internal_network(
    live_overlay: bool,
) -> None:
    models = [_compose("docker-compose.full.yml")]
    if live_overlay:
        models.append(_compose("docker-compose.live.yml"))

    worker_networks = set()
    prometheus_networks = set()
    network_config = {}
    for model in models:
        worker = model["services"]["notifications-worker"]
        assert not worker.get("ports"), "worker monitoring must not publish a host port"
        assert not worker.get("network_mode"), (
            "worker must use its own bridge namespace"
        )
        worker_networks.update(worker.get("networks", []))
        prometheus = model["services"]["prometheus"]
        assert not prometheus.get("network_mode"), (
            "scraper must use its bridge networks"
        )
        prometheus_networks.update(prometheus.get("networks", []))
        for name, config in model.get("networks", {}).items():
            network_config[name] = {**network_config.get(name, {}), **(config or {})}

    assert worker_networks == {"internal", "public"}
    assert "internal" in prometheus_networks
    assert network_config["internal"].get("internal") is True
    assert not network_config["internal"].get("external")
    worker = models[0]["services"]["notifications-worker"]
    assert "http://127.0.0.1:9101/healthz" in " ".join(worker["healthcheck"]["test"])


def test_backend_compose_healthchecks_use_lean_readiness_endpoint() -> None:
    for relative_path in ("docker-compose.yml", "docker-compose.full.yml"):
        healthcheck = _compose(relative_path)["services"]["backend"]["healthcheck"]
        command = " ".join(str(part) for part in healthcheck["test"])

        assert "/health/ready" in command, relative_path
        assert "/healthz" not in command, relative_path


def test_tempo_uses_one_canonical_configuration() -> None:
    canonical_source = "./infrastructure/observability/tempo.yaml:"

    for relative_path in ("docker-compose.yml", "docker-compose.full.yml"):
        volumes = _compose(relative_path)["services"]["tempo"]["volumes"]
        assert any(str(volume).startswith(canonical_source) for volume in volumes), (
            relative_path
        )

    overlay_tempo = _compose("docker-compose.observability.yml")["services"]["tempo"]
    assert "command" not in overlay_tempo
    assert "volumes" not in overlay_tempo

    assert not (ROOT / "config/tempo.yaml").exists()


def test_temporal_waits_for_its_healthy_jwks_source() -> None:
    for relative_path in ("docker-compose.yml", "docker-compose.full.yml"):
        temporal = _compose(relative_path)["services"]["temporal"]
        assert temporal["depends_on"]["backend"]["condition"] == "service_healthy"


def test_rs256_backend_mounts_the_launcher_managed_keypair() -> None:
    for relative_path in ("docker-compose.yml", "docker-compose.full.yml"):
        backend = _compose(relative_path)["services"]["backend"]
        assert {
            "type": "bind",
            "source": "./.secrets/jwt_rs256.pem",
            "target": "/app/.secrets/jwt_rs256.pem",
            "read_only": True,
            "bind": {"create_host_path": False},
        } in backend["volumes"]
        assert not any(
            volume.get("source") == "./.secrets"
            for volume in backend["volumes"]
            if isinstance(volume, dict)
        )


def test_file_processor_exports_traces_to_tempo() -> None:
    config = _read("services/file-processor/internal/config/config.go")
    main = _read("services/file-processor/cmd/file-processor/main.go")

    assert 'viper.SetDefault("otlp_endpoint", "tempo:4317")' in config
    assert 'endpoint = "tempo:4317"' in main
    assert "jaeger:4317" not in config
    assert "jaeger:4317" not in main

    for relative_path in ("docker-compose.full.yml", "docker-compose.go.yml"):
        environment = _compose(relative_path)["services"]["file-processor"][
            "environment"
        ]
        assert environment["FP_OTLP_ENDPOINT"] == "tempo:4317"
        assert str(environment["FP_OTLP_INSECURE"]).lower() == "true"


def test_gateway_exports_traces_to_tempo() -> None:
    config = _read("services/gateway/internal/config/config.go")
    gateway = _compose("docker-compose.full.yml")["services"]["gateway"]

    assert 'getEnv("OTEL_EXPORTER_OTLP_ENDPOINT", "tempo:4317")' in config
    assert "jaeger:4317" not in config
    assert gateway["environment"]["OTEL_EXPORTER_OTLP_ENDPOINT"] == "tempo:4317"


def test_config_rollouts_restart_telemetry_clients_after_tempo_is_ready() -> None:
    services = _compose("docker-compose.full.yml")["services"]

    for service_name in ("gateway", "file-processor"):
        service = services[service_name]
        assert (
            "DOCKER_CONFIG_REVISION"
            in service["labels"]["com.university-ecosystem.config-revision"]
        )
        assert service["depends_on"]["tempo-healthprobe"]["condition"] == (
            "service_healthy"
        )

    assert services["gateway"]["depends_on"]["backend"]["condition"] == (
        "service_healthy"
    )


def test_prometheus_scrapes_the_authenticated_backend_and_real_exporters() -> None:
    launcher = _read("start-docker.ps1")
    prometheus_config = _read("infrastructure/observability/prometheus.yml")

    assert "Ensure-MetricsEnvironment" in launcher
    assert "username: metrics_scraper" in prometheus_config
    assert "password_file: /tmp/backend_metrics_password" in (prometheus_config)
    assert "redis-exporter:9121" in prometheus_config
    assert "redis:6379" not in prometheus_config
    assert "nats:8222" not in prometheus_config

    full = _compose("docker-compose.full.yml")["services"]
    assert full["prometheus"]["image"] == PROMETHEUS_IMAGE
    assert full["backend"]["environment"]["ENABLE_METRICS_ENDPOINT"] == "true"
    assert full["backend"]["environment"]["METRICS_BASIC_AUTH_USERNAME"] == (
        "metrics_scraper"
    )
    observability = _compose("docker-compose.observability.yml")["services"]
    assert observability["prometheus"]["image"] == PROMETHEUS_IMAGE
    observability_backend = observability["backend"]
    assert (
        observability_backend["environment"]["METRICS_BASIC_AUTH_USERNAME"]
        == "metrics_scraper"
    )
    assert "redis-exporter" in full
    # SeaweedFS does not serve MinIO's metrics API (ADR-042 follow-up).
    assert "MINIO_PROMETHEUS_AUTH_TYPE" not in full["minio"]["environment"]
    assert "job_name: 'minio'" not in prometheus_config
    prometheus_volumes = full["prometheus"]["volumes"]
    assert any(
        "prometheus.yml:/etc/prometheus/prometheus.yml:ro" in item
        for item in prometheus_volumes
    )
    assert "METRICS_BASIC_AUTH_PASSWORD" in full["prometheus"]["environment"]
    assert "/tmp/backend_metrics_password" in full["prometheus"]["command"][0]  # noqa: S108 - container contract

    alert_rules = _read("infrastructure/observability/alerts/gateway.yaml")
    assert "(mul " not in alert_rules
    assert "humanizePercentage" in alert_rules


def test_local_grafana_is_persistent_and_offline_safe() -> None:
    required_environment = {
        "GF_ANALYTICS_REPORTING_ENABLED": "false",
        "GF_ANALYTICS_CHECK_FOR_UPDATES": "false",
        "GF_ANALYTICS_CHECK_FOR_PLUGIN_UPDATES": "false",
        "GF_PLUGINS_PREINSTALL_DISABLED": "true",
        "GF_PLUGINS_PUBLIC_KEY_RETRIEVAL_DISABLED": "true",
    }
    for relative_path in (
        "docker-compose.full.yml",
        "docker-compose.observability.yml",
    ):
        grafana = _compose(relative_path)["services"]["grafana"]
        for key, expected in required_environment.items():
            assert str(grafana["environment"][key]).lower() == expected
        assert str(grafana["environment"]["GF_DATABASE_WAL"]).lower() == "true"
        assert any("/var/lib/grafana" in item for item in grafana["volumes"])
        assert not any(
            item.endswith("/etc/grafana/provisioning:ro") for item in grafana["volumes"]
        )


def test_full_stack_observability_is_wired_end_to_end() -> None:
    services = _compose("docker-compose.full.yml")["services"]

    assert "alloy" in services
    assert "loki-healthprobe" in services["alloy"]["depends_on"]
    assert any("/var/tempo" in item for item in services["tempo"]["volumes"])
    assert any("/loki" in item for item in services["loki"]["volumes"])


def test_temporal_namespace_init_is_quietly_idempotent() -> None:
    init_script = _read("scripts/temporal/namespace-init.sh")
    for relative_path in ("docker-compose.yml", "docker-compose.full.yml"):
        service = _compose(relative_path)["services"]["temporal-namespace-init"]
        assert service["entrypoint"] == ["/bin/sh", "/etc/temporal/namespace-init.sh"]
        assert service["command"] == []
        assert service["network_mode"] == "service:temporal"
        assert "networks" not in service
        assert service.get("environment", {}) == {}
        assert service["user"] == "1000:1000"
        assert service["read_only"] is True
        assert service["cap_drop"] == ["ALL"]
        assert service["security_opt"] == ["no-new-privileges:true"]
        assert {mount["target"] for mount in service["volumes"]} == {
            "/etc/temporal/namespace-init.sh",
            "/run/temporal-bootstrap/profile.toml",
            "/run/temporal-worker/token",
        }
        assert all(
            mount["type"] == "bind"
            and mount["read_only"] is True
            and mount["bind"]["create_host_path"] is False
            for mount in service["volumes"]
        )
        assert (
            "env -i PATH=/usr/local/bin:/usr/bin:/bin HOME=/tmp temporal" in init_script
        )
        assert "127.0.0.1:7233" in init_script
        assert '--config-file "$worker_profile"' in init_script
        assert '--config-file "$profile"' in init_script
        assert "operator namespace create" in init_script
        assert "exit 0" in init_script


def test_temporal_frontend_binds_every_attached_compose_network() -> None:
    """The namespace/client network must reach a multi-network Temporal server."""
    for relative_path in ("docker-compose.yml", "docker-compose.full.yml"):
        services = _compose(relative_path)["services"]
        temporal = services["temporal"]
        namespace_init = services["temporal-namespace-init"]

        assert temporal["environment"]["BIND_ON_IP"] == "0.0.0.0"  # noqa: S104
        assert namespace_init["network_mode"] == "service:temporal"
        assert "networks" not in namespace_init
    base_temporal_networks = set(
        _compose("docker-compose.yml")["services"]["temporal"]["networks"]
    )
    for relative_path in ("docker-compose.full.yml", "docker-compose.go.yml"):
        services = _compose(relative_path)["services"]
        temporal_networks = set(services.get("temporal", {}).get("networks", {}))
        if not temporal_networks:
            temporal_networks = base_temporal_networks
        assert temporal_networks & set(services["file-processor"]["networks"])

    temporal_config = yaml.safe_load(_read("services/temporal/config.yaml"))
    rpc = temporal_config["services"]["frontend"]["rpc"]
    assert rpc["bindOnLocalHost"] is False
    assert rpc["bindOnIP"] == "0.0.0.0"  # noqa: S104 - the authenticated public frontend
    # Internal services share the container. Only loopback can reach them, so
    # the unauthenticated internal-frontend is never on another container's network.
    for service in ("internal-frontend", "matching", "history", "worker"):
        rpc = temporal_config["services"][service]["rpc"]
        assert rpc["bindOnLocalHost"] is False
        assert rpc["bindOnIP"] == "127.0.0.1"
    assert temporal_config["global"]["membership"]["broadcastAddress"] == "127.0.0.1"


def test_temporal_runs_internal_frontend_for_the_worker_system_client() -> None:
    """Without internal-frontend the scanner's system client uses the auth-gated public port."""
    temporal_config = yaml.safe_load(_read("services/temporal/config.yaml"))
    services = temporal_config["services"]
    authorization = temporal_config["global"]["authorization"]
    assert authorization["claimMapper"] == "default"
    assert authorization["authorizer"] == "default"
    assert authorization["audience"] == "temporal"
    assert authorization["jwtKeyProvider"]["keySourceURIs"] == ["${TEMPORAL_JWKS_URL}"]

    internal_ports = {
        str(port)
        for name, spec in services.items()
        if name != "frontend"
        for port in (
            spec["rpc"]["grpcPort"],
            spec["rpc"]["membershipPort"],
        )
    }
    internal_http_port = services["internal-frontend"]["rpc"].get("httpPort")
    if internal_http_port:
        internal_ports.add(str(internal_http_port))

    for relative_path in ("docker-compose.yml", "docker-compose.full.yml"):
        temporal = _compose(relative_path)["services"]["temporal"]
        assert temporal["environment"]["TEMPORAL_SERVICES"] == (
            "frontend,history,matching,worker,internal-frontend"
        )
        assert temporal["environment"]["TEMPORAL_JWKS_URL"].startswith("https://")
        ca_volume = (
            "temporal_jwks_ca"
            if relative_path == "docker-compose.yml"
            else "temporal-jwks-ca"
        )
        assert set(temporal["volumes"]) == {
            "./services/temporal/config.yaml:/etc/temporal/config/docker.yaml:ro",
            "./services/temporal/entrypoint.sh:/etc/temporal/entrypoint.sh:ro",
            f"{ca_volume}:/etc/temporal/jwks-ca:ro",
        }
        published_ports = temporal.get("ports", [])
        published_container_ports = set()
        for declaration in published_ports:
            assert isinstance(declaration, str)
            host_ip, _host_port, container_port = declaration.split(":")
            assert host_ip == "127.0.0.1"
            published_container_ports.add(container_port)
        assert published_container_ports <= {"7233", "7243"}
        assert not internal_ports & published_container_ports

    assert services["internal-frontend"]["rpc"]["grpcPort"] == 7236
    assert "authorization" not in services["internal-frontend"]


def test_postgres_database_bootstrap_is_cleanly_idempotent() -> None:
    for relative_path in ("docker-compose.yml", "docker-compose.full.yml"):
        services = _compose(relative_path)["services"]
        database_init = services["postgres-databases-init"]
        command = database_init["command"][0]

        assert "SELECT 1 FROM pg_database" in command
        for database in ("spicedb", "temporal", "temporal_visibility"):
            assert database in command
        assert database_init["depends_on"]["postgres"]["condition"] == (
            "service_healthy"
        )
        assert (
            services["spicedb"]["depends_on"]["postgres-databases-init"]["condition"]
            == "service_completed_successfully"
        )
        assert (
            services["temporal-admin-tools"]["depends_on"]["postgres-databases-init"][
                "condition"
            ]
            == "service_completed_successfully"
        )
        assert "create-database" not in services["temporal-admin-tools"]["command"][0]

    launcher = _read("start-docker.ps1")
    assert 'psql -U postgres -c "CREATE DATABASE spicedb"' not in launcher


def test_compose_files_do_not_claim_global_project_or_container_names() -> None:
    """Compose-generated project resources must not have globally fixed names.

    Host ports are intentionally fixed by the local developer contract, so this
    check prevents container/network/volume name collisions rather than
    claiming that two complete stacks can bind the same ports concurrently.
    """
    compose_paths = sorted(ROOT.glob("docker-compose*.yml"))
    assert compose_paths, "No supported Compose files were discovered"

    for compose_path in compose_paths:
        relative_path = compose_path.relative_to(ROOT).as_posix()
        compose = _compose(relative_path)
        # ADR-042: the two base stacks declare one stable default project so
        # the SeaweedFS volume (`<project>_seaweedfs_data`) and the legacy
        # MinIO volume guard resolve the same names from any checkout or
        # detached worktree. COMPOSE_PROJECT_NAME and `-p` still override it
        # (the live stand uses a unique owner-marked project); overlays must
        # not name a project.
        expected_name = (
            "university_ecosystem"
            if relative_path in {"docker-compose.yml", "docker-compose.full.yml"}
            else None
        )
        assert compose.get("name") == expected_name, (
            f"{relative_path} fixes an unexpected global Compose project name "
            "instead of allowing the launcher or worktree directory to provide one"
        )
        services = compose.get("services", {})
        offenders = sorted(
            service_name
            for service_name, service in services.items()
            if service is not None and "container_name" in service
        )
        assert offenders == [], (
            f"{relative_path} contains globally conflicting container_name values: "
            f"{offenders}"
        )


def test_launcher_seed_commands_are_compose_project_safe() -> None:
    launcher = _read("start-docker.ps1")

    assert "university_ecosystem-backend-1" not in launcher
    assert "docker compose -f `$ComposeFile --env-file `$EnvFile cp" not in launcher
    assert (
        "$ComposeCommand = \"docker compose $($ComposeArgs -join ' ') "
        '--env-file .env.docker"'
    ) in launcher
    expected_commands = (
        'Write-Host "       python -m scripts.live_stand up --ref HEAD"',
        'Write-Host "       python -m scripts.live_stand seed --demo"',
        'Write-Host "       python -m scripts.live_stand e2e (optional)"',
    )
    for command in expected_commands:
        assert launcher.count(command) == 1, (
            f"Expected exactly one launcher command: {command}"
        )
    assert (
        'Write-Host "Demo seeding and optional live E2E stand (separate from this stack):"'
        in launcher
    )
    assert (
        "The stand runs the full stack by default; explicitly select its owner-bound Core dependency closure with --stack core."
        in launcher
    )
    assert (
        "Choose a stack only when host resources are available for that selection."
        in launcher
    )
    live_stand_up = 'Write-Host "       python -m scripts.live_stand up --ref HEAD"'
    live_stand_seed = 'Write-Host "       python -m scripts.live_stand seed --demo"'
    live_stand_e2e = 'Write-Host "       python -m scripts.live_stand e2e (optional)"'
    assert launcher.count(live_stand_up) == 1
    assert launcher.count(live_stand_seed) == 1
    assert launcher.count(live_stand_e2e) == 1
    assert launcher.index(live_stand_up) < launcher.index(live_stand_seed)
    assert launcher.index(live_stand_seed) < launcher.index(live_stand_e2e)
    assert "scripts/seed_demo_data.py" not in launcher
    assert "seed_admin_data.py" not in launcher
    assert "Login:" not in launcher


def test_smoke_script_is_printable_in_the_windows_launcher_console() -> None:
    """The supported PowerShell flow may inherit the default CP1251 code page."""
    smoke_script = _read("scripts/smoke_test.py")
    smoke_script.encode("cp1251")
    assert (
        'frontend_url = os.environ.get("FRONTEND_URL", "http://localhost/login")'
        in smoke_script
    )


def test_local_frontend_documentation_uses_caddy_as_supported_entry() -> None:
    for relative_path in (
        "README.md",
        "README.ru.md",
        "docs/DEPLOY.md",
        "docs/DEPLOY.en.md",
    ):
        document = _read(relative_path)
        assert "localhost:8081" not in document
        assert "127.0.0.1:8081" not in document
        assert "Caddy" in document

    assert "Digital Hub (Caddy edge, including Frontend SSR)" in _read("README.md")
    assert "Единый цифровой хаб (Caddy edge, включая Frontend SSR)" in _read(
        "README.ru.md"
    )
    english_deploy = _read("docs/DEPLOY.en.md")
    assert "host ports `80` and `443`" in english_deploy
    assert "full-Compose Caddyfile serves the app on `:80`" in english_deploy
    assert "Caddy proxies requests to `frontend:3000`" in english_deploy
    russian_deploy = _read("docs/DEPLOY.md")
    russian_frontend_line = next(
        line for line in russian_deploy.splitlines() if "`frontend_net`" in line
    )
    assert all(
        detail in russian_frontend_line
        for detail in (
            "Caddy",
            "`80`",
            "`443`",
            "`:80`",
            "`frontend:3000`",
        )
    )

    for document in (russian_deploy, english_deploy):
        assert "(../README.md#2-ignition)" in document
        assert "docker compose up -d frontend caddy" not in document

    readme = _read("README.md")
    assert "### 2. Ignition\n" in readme
    ignition = readme.split("### 2. Ignition\n", 1)[1].split("\n### ", 1)[0]
    assert r".\start-docker.ps1 -Build" in ignition
    assert '$ComposeFile = "docker-compose.full.yml"' in _read("start-docker.ps1")
    full_compose = _compose("docker-compose.full.yml")
    assert {"frontend", "caddy", "gateway", "ws-hub"} <= full_compose["services"].keys()


def test_production_temporal_entrypoint_never_enables_no_auth() -> None:
    """The shared Compose entrypoint must not opt Temporal out of auth.

    Both supported Compose stacks mount this same entrypoint, so a flag that
    enables the no-authorizer mode here would also be active in the
    production-like stack.  Local development can use an explicit override
    when needed; the production-capable path must remain fail-closed.
    """
    entrypoint = _read("services/temporal/entrypoint.sh")
    assert "--allow-no-auth" not in entrypoint
    assert "TEMPORAL_ALLOW_NO_AUTH" not in entrypoint

    temporal_config = yaml.safe_load(_read("services/temporal/config.yaml"))
    authorization = temporal_config["global"]["authorization"]
    assert authorization["claimMapper"] == "default"
    assert authorization["jwtKeyProvider"]["keySourceURIs"]

    for relative_path in ("docker-compose.yml", "docker-compose.full.yml"):
        temporal = _compose(relative_path)["services"]["temporal"]
        assert temporal["entrypoint"] == [
            "/bin/sh",
            "/etc/temporal/entrypoint.sh",
        ]
        assert "TEMPORAL_ALLOW_NO_AUTH" not in temporal.get("environment", {})

    for relative_path in ("docker-compose.yml", "docker-compose.full.yml"):
        command = _compose(relative_path)["services"]["spicedb"]["command"]
        assert "--telemetry-endpoint=" in command
        assert "--skip-release-check=true" in command


def test_spicedb_does_not_log_database_credentials_and_has_watch_support() -> None:
    for relative_path in ("docker-compose.yml", "docker-compose.full.yml"):
        services = _compose(relative_path)["services"]
        postgres = services["postgres"]
        migration = services["spicedb-migrate"]
        spicedb = services["spicedb"]

        assert "${POSTGRES_PASSWORD}" not in spicedb["command"]
        assert spicedb["environment"]["PGPASSWORD"].startswith(
            "${UE_SPICEDB_DB_PASSWORD:?"
        )
        assert "track_commit_timestamp=on" in postgres["command"]

        assert migration["image"] == spicedb["image"]
        assert migration["command"][:3] == ["datastore", "migrate", "head"]
        assert "--skip-release-check=true" in migration["command"]
        assert migration["environment"]["PGPASSWORD"].startswith(
            "${UE_SPICEDB_DB_PASSWORD:?"
        )
        assert migration["depends_on"]["postgres-databases-init"]["condition"] == (
            "service_completed_successfully"
        )
        assert spicedb["depends_on"]["spicedb-migrate"]["condition"] == (
            "service_completed_successfully"
        )

    launcher = _read("start-docker.ps1")
    assert "Running SpiceDB migrations" not in launcher
    assert "SpiceDB migration failed or already up-to-date" not in launcher


def test_launcher_manages_independent_application_secrets() -> None:
    launcher = _read("start-docker.ps1")
    example = _env_values(".env.docker.example")
    managed = {
        "TOKEN_HMAC_SECRET",
        "CSRF_HMAC_SECRET",
        "INTERNAL_HMAC_SECRET",
        "IDEMPOTENCY_HMAC_SECRET",
    }

    assert "Ensure-ApplicationSecrets" in launcher
    assert managed <= example.keys()
    for key in managed:
        assert key in launcher

    gateway = _compose("docker-compose.full.yml")["services"]["gateway"]
    assert gateway["environment"]["INTERNAL_HMAC_SECRET"] == (
        "${INTERNAL_HMAC_SECRET:?INTERNAL_HMAC_SECRET is required - run start-docker.ps1}"
    )
    assert gateway["environment"]["FILE_PROCESSING_CAPABILITY_SECRET"] == (
        "${INTERNAL_HMAC_SECRET:?INTERNAL_HMAC_SECRET is required - run start-docker.ps1}"
    )


def test_launcher_waits_for_prometheus_readiness_not_just_process_state() -> None:
    script = _read("start-docker.ps1")
    services_start = script.index("$fullReadiness = [ordered]@{")
    services_end = script.index(
        "\n}\n\nif ($script:LiveAcceptanceCore)", services_start
    )
    services_block = script[services_start:services_end]
    entry = re.search(r"prometheus\s+= @\{([^\n]+)", services_block)

    assert entry is not None
    assert 'type = "http"' in entry.group(1)
    assert (
        'Get-LocalServiceUrl -Name PROMETHEUS -DefaultPort 9090 -Path "/-/healthy"'
        in entry.group(1)
    )
    selection_start = script.index(
        "$services = Get-StartupReadinessInventory", services_end
    )
    selection_end = script.index("do {", selection_start)
    assert "-FullReadiness $fullReadiness" in script[selection_start:selection_end]
    assert (
        "Test-ServiceHttp -Url $services[$name].url -Timeout $requestTimeout"
        in (script[selection_end:])
    )


def test_launcher_recreates_services_when_bind_mounted_configs_change() -> None:
    script = _read("start-docker.ps1")
    services = _compose("docker-compose.full.yml")["services"]

    assert "Ensure-DockerConfigRevision" in script
    for relative_path in (
        "config/nats.conf.template",
        "services/temporal/config.yaml",
        "infrastructure/observability/prometheus.yml",
        "infrastructure/observability/alloy/config.alloy",
        "infrastructure/Caddyfile",
    ):
        assert relative_path in script

    for service_name in (
        "nats",
        "temporal",
        "tempo",
        "loki",
        "alloy",
        "prometheus",
        "grafana",
        "caddy",
    ):
        assert (
            "DOCKER_CONFIG_REVISION"
            in services[service_name]["labels"][
                "com.university-ecosystem.config-revision"
            ]
        ), service_name


def test_launcher_requires_all_prometheus_targets_to_be_up() -> None:
    script = _read("start-docker.ps1")

    assert "Wait-PrometheusTargets" in script
    assert "Prometheus scrape targets are healthy" in script
    assert script.index("Wait-PrometheusTargets") < script.rindex(
        "Prometheus scrape targets are healthy"
    )


def test_compose_uses_one_supported_outbox_processor() -> None:
    for relative_path in ("docker-compose.yml", "docker-compose.full.yml"):
        services = _compose(relative_path)["services"]

        assert "debezium" not in services
        assert "cdc-outbox-worker" not in services
        assert services["outbox-worker"]["command"] == "python -m app.workers.outbox"
        assert "ENABLE_CDC_OUTBOX" not in services["outbox-worker"].get(
            "environment", {}
        )
        assert (
            str(services["backend"]["environment"]["EMBEDDED_OUTBOX_WORKER_ENABLED"])
            .strip()
            .lower()
            == "false"
        )


def test_nats_consumers_wait_for_a_healthy_broker() -> None:
    for relative_path in ("docker-compose.yml", "docker-compose.full.yml"):
        services = _compose(relative_path)["services"]

        assert "nats" in services
        for consumer in ("backend", "notifications-worker", "outbox-worker"):
            dependency = services[consumer]["depends_on"]["nats"]
            assert dependency["condition"] == "service_healthy"


def test_full_nats_credentials_use_literal_safe_config_rendering() -> None:
    project = _compose("docker-compose.full.yml")
    nats = project["services"]["nats"]
    entrypoint = nats["entrypoint"]
    assert entrypoint[:2] == ["sh", "-c"]
    renderer = entrypoint[2]

    assert "set -eu" in renderer
    assert "umask 077" in renderer
    assert "LC_ALL=C awk" in renderer
    assert 'ENVIRON["NATS_USER"]' in renderer
    assert 'ENVIRON["NATS_PASSWORD"]' in renderer
    assert "function quote_nats" in renderer
    assert "function render_line" in renderer
    assert "control_hex" in renderer
    assert "print render_line($$0, user, password)" in renderer
    assert "user_marker_count != 1 || password_marker_count != 1" in renderer
    assert "exec /usr/local/bin/nats-server --config /tmp/nats.conf" in renderer
    assert "sed " not in renderer
    assert "envsubst" not in renderer
    assert "--user" not in renderer
    assert "--pass" not in renderer

    assert nats["image"] == (
        "nats:2.15.0-alpine@sha256:"
        "ac8f88a6494bffc2c2a5289a0ca61cb28a9145c11ba5677cf24265d07f46d8d4"
    )
    assert nats["environment"] == [
        "NATS_USER=" + "$" + "{NATS_USER:?NATS_USER is required - set in .env file}",
        "NATS_PASSWORD="
        + "$"
        + "{NATS_PASSWORD:?NATS_PASSWORD is required - set in .env file}",
    ]
    assert nats["volumes"] == [
        "./config/nats.conf.template:/etc/nats/nats.conf.template:ro",
        "nats-data:/data",
    ]
    assert nats["networks"] == ["internal"]
    assert "ports" not in nats
    assert nats["restart"] == "unless-stopped"
    assert nats["deploy"]["resources"]["limits"] == {"cpus": "0.25", "memory": "1G"}
    assert nats["healthcheck"]["test"] == [
        "CMD",
        "wget",
        "-qO-",
        "http://localhost:8222/healthz",
    ]

    template = _read("config/nats.conf.template")
    assert "port: 4222\nhttp_port: 8222\n" in template
    assert "  store_dir: /data\n  max_file: 10GB\n  max_mem: 512MB\n" in template
    assert template.count("@NATS_USER@") == 1
    assert template.count("@NATS_PASSWORD@") == 1
    assert "$NATS_USER" not in template
    assert "$NATS_PASSWORD" not in template


def test_base_nats_credentials_use_literal_safe_config_rendering(
    tmp_path: Path,
) -> None:
    nats = _compose("docker-compose.yml")["services"]["nats"]
    entrypoint = nats["entrypoint"]
    assert entrypoint[0] == "sh"
    assert entrypoint[1] in {"-c", "-ec"}
    assert len(entrypoint) == 3
    renderer = entrypoint[2]

    assert "umask 077" in renderer
    assert "LC_ALL=C awk" in renderer
    assert 'ENVIRON["NATS_AUTH_TOKEN"]' in renderer
    assert "function quote_nats" in renderer
    assert re.search(
        r'quote_nats\(\s*ENVIRON\["NATS_AUTH_TOKEN"\]\s*\)', renderer
    ) or re.search(
        r'(\w+)\s*=\s*ENVIRON\["NATS_AUTH_TOKEN"\].*?quote_nats\(\s*\1\s*\)',
        renderer,
        re.DOTALL,
    )
    assert (
        'ENVIRON["NATS_AUTH_TOKEN"] == ""' in renderer
        or re.search(
            r'if\s*\(\s*length\(\s*ENVIRON\["NATS_AUTH_TOKEN"\]\s*\)\s*==\s*0\s*\)',
            renderer,
        )
        or re.search(
            r'(\w+)\s*=\s*ENVIRON\["NATS_AUTH_TOKEN"\].*?'
            r'if\s*\(\s*(?:\1\s*==\s*""|length\(\s*\1\s*\)\s*==\s*0)\s*\)',
            renderer,
            re.DOTALL,
        )
    )
    assert "> /tmp/nats.conf" in renderer
    assert "nats-server --config /tmp/nats.conf" in renderer
    assert re.search(r"printf\b[^\n]*\$\$NATS_AUTH_TOKEN", renderer) is None
    assert "$$NATS_AUTH_TOKEN" not in renderer
    assert "sed " not in renderer
    assert "envsubst" not in renderer

    sh_candidate = shutil.which("sh")
    sh_path = (
        Path(sh_candidate)
        if sh_candidate is not None
        else Path(r"C:\Program Files\Git\bin\sh.exe")
    )
    assert sh_path.is_file(), f"POSIX sh not found at {sh_path}"

    default_conf_path = "/".join(("", "tmp", "nats.conf"))
    script_lines = renderer.replace("$$", "$").splitlines()
    assert script_lines
    assert script_lines[-1] == f"exec nats-server --config {default_conf_path}"
    script_template = "\n".join(script_lines[:-1]) + "\n"
    assert script_template.count(f"> {default_conf_path}") == 1

    async def run_renderer(conf_path: Path, auth_token: str) -> tuple[int | None, str]:
        script = script_template.replace(
            f"> {default_conf_path}", f"> {shlex.quote(conf_path.as_posix())}"
        )
        assert default_conf_path not in script
        script_path = conf_path.with_suffix(".sh")
        script_path.write_text(script, encoding="utf-8", newline="\n")
        process = await asyncio.create_subprocess_exec(
            str(sh_path),
            "-e",
            script_path.as_posix(),
            env={**os.environ, "NATS_AUTH_TOKEN": auth_token},
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        try:
            _, stderr = await asyncio.wait_for(process.communicate(), timeout=20)
        except TimeoutError:
            process.kill()
            await process.wait()
            raise
        return process.returncode, stderr.decode("utf-8", errors="replace")

    def decode_nats_quoted_string(quoted: str) -> str:
        assert len(quoted) >= 2 and quoted.startswith('"') and quoted.endswith('"')
        inner = quoted[1:-1]
        simple_escapes = {
            "\\": "\\",
            '"': '"',
            "n": "\n",
            "r": "\r",
            "t": "\t",
        }
        chars: list[str] = []
        idx = 0
        while idx < len(inner):
            ch = inner[idx]
            if ch != "\\":
                chars.append(ch)
                idx += 1
                continue
            assert idx + 1 < len(inner), "trailing backslash in quoted NATS string"
            nxt = inner[idx + 1]
            if nxt in simple_escapes:
                chars.append(simple_escapes[nxt])
                idx += 2
            elif nxt == "x":
                assert idx + 3 < len(inner), "truncated hex escape in NATS string"
                hex_digits = inner[idx + 2 : idx + 4]
                chars.append(chr(int(hex_digits, 16)))
                idx += 4
            else:
                raise AssertionError(f"unexpected escape sequence: \\{nxt}")
        return "".join(chars)

    token = "".join(
        [
            "alpha",
            '"',
            "beta",
            "\\",
            "gamma",
            "$",
            "(echo injected)",
            "&",
            "delta",
            "\t",
            "eps",
            "\r",
            "zeta",
            "\x07",
            "\n",
            'authorization { user: "injected" }',
        ]
    )
    target_conf = tmp_path / "nats.conf"
    returncode, stderr = asyncio.run(run_renderer(target_conf, token))
    assert returncode == 0, f"renderer failed: {stderr}"
    assert stderr == "", stderr
    assert target_conf.exists()

    rendered_lines = target_conf.read_text(encoding="utf-8").splitlines()
    auth_block_lines = [
        line for line in rendered_lines if line.strip().startswith("authorization {")
    ]
    assert len(auth_block_lines) == 1
    assert all(not line.strip().startswith("user:") for line in rendered_lines)
    assert not any(
        "authorization { user:" in line
        for line in rendered_lines
        if not line.strip().startswith("token:")
    )

    token_lines = [line for line in rendered_lines if line.strip().startswith("token:")]
    assert len(token_lines) == 1
    token_match = re.fullmatch(r'\s*token:\s*(".*")\s*', token_lines[0])
    assert token_match is not None
    assert decode_nats_quoted_string(token_match.group(1)).encode("utf-8") == (
        token.encode("utf-8")
    )

    empty_conf = tmp_path / "empty.conf"
    empty_returncode, empty_stderr = asyncio.run(run_renderer(empty_conf, ""))
    assert empty_returncode != 0, f"expected failure for empty token: {empty_stderr}"
    # POSIX shell creates the redirect target before awk validates the token.
    assert not empty_conf.exists() or empty_conf.read_bytes() == b""


def test_base_python_services_keep_nats_token_out_of_the_url() -> None:
    services = _compose("docker-compose.yml")["services"]
    expected_token = "${NATS_PASSWORD:?NATS_PASSWORD is required - set in .env file}"

    for service_name in ("backend", "notifications-worker", "outbox-worker"):
        environment = services[service_name]["environment"]
        assert environment["NATS_URL"] == "nats://nats:4222"
        assert environment["NATS_AUTH_TOKEN"] == expected_token

    assert services["nats"]["environment"]["NATS_AUTH_TOKEN"] == expected_token


def test_compose_has_no_hardcoded_or_optional_secret_fallbacks() -> None:
    secret_names = (
        "POSTGRES_PASSWORD",
        "REDIS_PASSWORD",
        "NATS_PASSWORD",
        "MINIO_ROOT_PASSWORD",
        "SECRET_KEY",
        "SPICEDB_PRESHARED_KEY",
        "WS_HUB_INTERNAL_SECRET",
        "GRAFANA_ADMIN_PASSWORD",
    )

    for relative_path in (
        "docker-compose.yml",
        "docker-compose.full.yml",
        "docker-compose.infra.yml",
        "docker-compose.observability.yml",
    ):
        compose_text = _read(relative_path)
        assert "DevRedisPass2024x" not in compose_text
        for name in secret_names:
            assert not re.search(rf"(?<!\$)\$\{{{name}(?:\}}|:-)", compose_text), (
                relative_path,
                name,
            )


def test_go_overlay_uses_the_base_nats_credential_contract() -> None:
    services = _compose("docker-compose.go.yml")["services"]

    expected_internal_token = "${WS_HUB_INTERNAL_SECRET:?WS_HUB_INTERNAL_SECRET is required - set in .env file}"
    assert (
        services["backend"]["environment"]["INTERNAL_AUTH_TOKEN"]
        == expected_internal_token
    )
    assert (
        services["ws-hub"]["environment"]["WS_HUB_INTERNAL_SECRET"]
        == expected_internal_token
    )
    assert (
        services["ws-hub"]["environment"]["INTERNAL_AUTH_TOKEN"]
        == expected_internal_token
    )

    for service_name, env_name in (
        ("ws-hub", "NATS_URL"),
        # The file processor has no NATS connection.
    ):
        nats_url = services[service_name]["environment"][env_name]
        assert "${NATS_PASSWORD:?" in nats_url
        assert "NATS_AUTH_TOKEN" not in nats_url

    ci_ws_hub_url = _compose("docker-compose.ci-loadtest.yml")["services"]["ws-hub"][
        "environment"
    ]["NATS_URL"]
    assert "${NATS_PASSWORD:?" in ci_ws_hub_url
    assert "NATS_AUTH_TOKEN" not in ci_ws_hub_url
    ci_services = _compose("docker-compose.ci-loadtest.yml")["services"]
    assert (
        ci_services["backend"]["environment"]["INTERNAL_AUTH_TOKEN"]
        == "${WS_HUB_INTERNAL_SECRET}"
    )
    assert (
        ci_services["ws-hub"]["environment"]["INTERNAL_AUTH_TOKEN"]
        == "${WS_HUB_INTERNAL_SECRET}"
    )

    nightly = _read(".github/workflows/nightly-full-gate.yml")
    load_job = nightly.split("  load-and-chaos:", maxsplit=1)[1]
    assert "NATS_PASSWORD: nightly-nats-token" in load_job


def test_full_compose_propagates_internal_chat_auth_token() -> None:
    services = _compose("docker-compose.full.yml")["services"]
    expected_token = "${WS_HUB_INTERNAL_SECRET:?WS_HUB_INTERNAL_SECRET is required - run start-docker.ps1}"

    assert services["backend"]["environment"]["INTERNAL_AUTH_TOKEN"] == expected_token
    assert services["ws-hub"]["environment"]["INTERNAL_AUTH_TOKEN"] == expected_token


def test_postgres_does_not_enable_retired_cdc_replication_settings() -> None:
    for relative_path in ("docker-compose.yml", "docker-compose.full.yml"):
        command = " ".join(
            str(part)
            for part in _compose(relative_path)["services"]["postgres"]["command"]
        )

        assert "track_commit_timestamp=on" in command
        assert "wal_level=logical" not in command
        assert "max_replication_slots" not in command
        assert "max_wal_senders" not in command


def test_file_processor_uses_prefixed_env_and_file_based_rs256_verification() -> None:
    for relative_path in ("docker-compose.full.yml", "docker-compose.go.yml"):
        service = _compose(relative_path)["services"]["file-processor"]
        environment = service["environment"]

        assert environment["FP_RSA_PUBLIC_KEY_FILE"] == (
            "/app/.secrets/jwt_rs256.pub.pem"
        )
        assert (
            environment["FP_JWT_AUDIENCE"]
            == "${JWT_AUDIENCE:-university-ecosystem-api}"
        )
        assert environment["FP_JWT_ISSUER"] == "${JWT_ISSUER:-university-ecosystem}"
        assert environment["FP_JWKS_URL"] == "http://backend:8000/.well-known/jwks.json"
        assert (
            environment["FP_JWKS_REFRESH_INTERVAL"] == "${JWKS_REFRESH_INTERVAL:-300}"
        )
        assert environment["FP_JWT_ACTIVE_KID"] == "${JWT_ACTIVE_KID:-primary}"
        assert "FP_REVOCATION_REDIS_URL" in environment
        assert all(
            not key.startswith(("NATS_", "MINIO_", "JWT_")) for key in environment
        )
        assert {
            "type": "bind",
            "source": "./.secrets/jwt_rs256.pub.pem",
            "target": "/app/.secrets/jwt_rs256.pub.pem",
            "read_only": True,
            "bind": {"create_host_path": False},
        } in service["volumes"]
        assert {
            "type": "bind",
            "source": "./.secrets/temporal_api_key",
            "target": "/app/.secrets/temporal_api_key",
            "read_only": True,
            "bind": {"create_host_path": False},
        } in service["volumes"]
        assert not any(
            volume.get("source") == "./.secrets"
            for volume in service["volumes"]
            if isinstance(volume, dict)
        )

        revocation_service = (
            "revocation-redis"
            if relative_path == "docker-compose.full.yml"
            else "revocation-valkey"
        )
        assert (
            service["depends_on"][revocation_service]["condition"] == "service_healthy"
        )
        assert "revocation_net" in service["networks"]


def test_outbox_healthcheck_requires_a_recent_event_loop_heartbeat() -> None:
    for relative_path in (
        "docker-compose.yml",
        "docker-compose.full.yml",
        "docker-compose.prod.yml",
    ):
        service = _compose(relative_path)["services"]["outbox-worker"]
        healthcheck = " ".join(str(part) for part in service["healthcheck"]["test"])

        assert "/tmp/worker.pid" in healthcheck  # noqa: S108 - container contract
        assert "/tmp/worker.heartbeat" in healthcheck  # noqa: S108 - container contract
        assert "getmtime" in healthcheck
        assert "sys.exit(0)" not in healthcheck


def test_production_pgbouncer_uses_a_supported_image_and_file_secret() -> None:
    compose = _compose("docker-compose.prod.yml")
    services = compose["services"]
    pgbouncer = services["pgbouncer"]
    postgres = services["postgres"]

    assert pgbouncer["image"] == (
        "edoburu/pgbouncer:v1.26.0-p0@sha256:"
        "b17551c776ef7e5769ef80b956d20f85e2fd25dd8912d31d58f782aad495b711"
    )
    assert "postgres_password" in compose["secrets"]
    assert compose["secrets"]["postgres_password"]["file"].startswith(
        "${POSTGRES_PASSWORD_SOURCE_FILE:"
    )
    assert set(pgbouncer["secrets"]) == {"ue_app_db_password", "ue_worker_db_password"}
    assert "postgres_password" in postgres["secrets"]
    assert postgres["environment"]["POSTGRES_PASSWORD_FILE"] == (
        "/run/secrets/postgres_password"
    )
    pooler_start = _read("infrastructure/pgbouncer/start.sh")
    assert "pool_mode = transaction" in pooler_start
    assert "server_tls_sslmode = prefer" in pooler_start
    assert "5432" in " ".join(pgbouncer["healthcheck"]["test"])
    assert "pgbouncer" not in services["migrations"]["depends_on"]
    assert services["migrations"]["depends_on"]["postgres"]["condition"] == (
        "service_healthy"
    )


def test_helm_outbox_scaler_targets_a_real_database_backed_worker() -> None:
    values = _compose("charts/university-ecosystem/values.yaml")
    deployment = _read(
        "charts/university-ecosystem/templates/outbox-worker-deployment.yaml"
    )
    backend = _read("charts/university-ecosystem/templates/backend-deployment.yaml")
    keda = _read("charts/university-ecosystem/templates/keda-scaledobjects.yaml")
    rbac = _read("charts/university-ecosystem/templates/rbac.yaml")
    network_policy = _read("charts/university-ecosystem/templates/network-policy.yaml")

    assert values["global"]["imageRegistry"] == ""
    assert "cdcWorker" not in values
    assert "postgres" not in values
    assert "postgresql" not in values
    assert values["outboxWorker"]["enabled"] is True
    assert "python -m app.workers.outbox" in deployment
    assert "EMBEDDED_OUTBOX_WORKER_ENABLED" in backend
    assert backend.count("path: /health/ready") == 2
    assert "path: /health/live" in backend
    assert "path: /healthz" not in backend
    assert "type: postgresql" in keda
    assert "connectionFromEnv: KEDA_POSTGRESQL_CONNECTION" not in keda
    keda_auth = _read("charts/university-ecosystem/templates/keda-trigger-auth.yaml")
    assert "secretTargetRef:" in keda_auth
    assert "stored_events" in keda
    assert "OUTBOX_EVENTS" not in keda
    assert (
        'list "backend" "gateway" "frontend" "ws-hub" "file-processor" "outbox-worker" "backup"'
        in rbac
    )
    assert "app.kubernetes.io/component: outbox-worker" in network_policy


def test_helm_references_only_real_workloads_and_services_select_their_pods() -> None:
    values = _compose("charts/university-ecosystem/values.yaml")
    file_processor_deployment = _read(
        "charts/university-ecosystem/templates/file-processor-deployment.yaml"
    )
    file_processor_service = _read(
        "charts/university-ecosystem/templates/file-processor-service.yaml"
    )
    gateway_service = _read(
        "charts/university-ecosystem/templates/gateway-service.yaml"
    )
    gateway_deployment = _read(
        "charts/university-ecosystem/templates/gateway-deployment.yaml"
    )
    secrets = _read("charts/university-ecosystem/templates/secrets.yaml")
    keda = _read("charts/university-ecosystem/templates/keda-scaledobjects.yaml")
    rbac = _read("charts/university-ecosystem/templates/rbac.yaml")
    network_policy = _read("charts/university-ecosystem/templates/network-policy.yaml")

    assert values["fileProcessor"]["enabled"] is False
    assert "rustOptimizer" not in values
    assert "rust-optimizer" not in keda
    assert ".Values.global.imagePullSecrets" in file_processor_deployment
    assert "FP_RSA_PUBLIC_KEY_FILE" in file_processor_deployment
    assert "jwt-rsa-public-key" in secrets
    assert "app.kubernetes.io/component: file-processor" in file_processor_service
    assert "university-ecosystem.selectorLabels" in file_processor_service
    assert "app: gateway" not in gateway_service
    assert "university-ecosystem.selectorLabels" in gateway_service
    assert 'prometheus.io/port: "9102"' in gateway_deployment
    assert 'prometheus.io/path: "/metrics"' in gateway_deployment
    assert "containerPort: 9102" in gateway_deployment
    assert (
        'list "backend" "gateway" "frontend" "ws-hub" "file-processor" "outbox-worker" "backup"'
        in rbac
    )
    assert "app.kubernetes.io/component: file-processor" in network_policy


def test_helm_images_do_not_gain_a_leading_slash_when_registry_is_empty() -> None:
    helpers = _read("charts/university-ecosystem/templates/_helpers.tpl")
    assert 'trimPrefix "/"' in helpers
    deployments = (
        "backend-deployment.yaml",
        "frontend-deployment.yaml",
        "gateway-deployment.yaml",
        "file-processor-deployment.yaml",
        "outbox-worker-deployment.yaml",
    )
    for name in deployments:
        deployment = _read(f"charts/university-ecosystem/templates/{name}")
        assert 'include "university-ecosystem.image"' in deployment, name
        assert ".Values.global.imagePullSecrets" in deployment, name


def test_helm_frontend_matches_the_node_ssr_runtime_contract() -> None:
    values = _compose("charts/university-ecosystem/values.yaml")
    deployment = _read("charts/university-ecosystem/templates/frontend-deployment.yaml")
    network_policy = _read("charts/university-ecosystem/templates/network-policy.yaml")

    assert values["frontend"]["service"]["port"] == 3000
    assert "runAsUser: 10001" in deployment
    assert "runAsGroup: 10001" in deployment
    assert "path: /healthz" in deployment
    assert "nginx-cache" not in deployment
    assert "name: BACKEND_ORIGIN" in deployment
    assert (
        'value: "http://{{ include "university-ecosystem.componentName" '
        '(dict "root" . "component" "backend") }}:{{ .Values.backend.service.port }}"'
        in deployment
    )
    assert "{{ .Values.frontend.service.port }}" in network_policy
    assert "app.kubernetes.io/component: backend" in network_policy

    for compose_name in ("docker-compose.yml", "docker-compose.full.yml"):
        frontend = _compose(compose_name)["services"]["frontend"]
        assert frontend["environment"]["BACKEND_ORIGIN"] == "http://backend:8000"


def _assert_secret_file_values(
    env: dict, secret_name: str, key_by_variable: dict
) -> None:
    for variable, key in key_by_variable.items():
        file_variable = f"{variable}_FILE"
        assert env[file_variable]["value"] == f"/run/secrets/{secret_name}/{key}"
        assert "valueFrom" not in env[file_variable]
        assert variable not in env


BACKEND_CONNECTION_SECRET_KEYS = {
    "database-url",
    "redis-backend-url",
    "rate-limit-storage-uri",
    "redis-revocation-url",
    "nats-url",
    "nats-auth-token",
}
BACKEND_APPLICATION_SECRET_KEYS = {
    "jwt-secret",
    "jwt-rsa-private-key",
    "internal-hmac-secret",
    "ws-hub-internal-secret",
    "csrf-hmac-secret",
    "spicedb-preshared-key",
    "audit-log-secret",
    "token-hmac-secret",
    "idempotency-hmac-secret",
    "mfa-totp-encryption-keys",
    "mfa-email-otp-hmac-keys",
    "mfa-email-otp-active-hmac-key-id",
    "mfa-email-delivery-keks",
    "mfa-email-delivery-active-kek-id",
    "mfa-trusted-device-hmac-keys",
    "mfa-trusted-device-active-hmac-key-id",
}
MIGRATION_CONNECTION_SECRET_KEYS = {
    # Owner login only: the runtime database-url key is never projected here.
    "migration-database-url",
    "redis-revocation-url",
    "redis-backend-url",
    "rate-limit-storage-uri",
    "nats-auth-token",
}
MIGRATION_APPLICATION_SECRET_KEYS = {
    "jwt-secret",
    "audit-log-secret",
    "ws-hub-internal-secret",
    "internal-hmac-secret",
    "spicedb-preshared-key",
    "token-hmac-secret",
    "idempotency-hmac-secret",
    "mfa-totp-encryption-keys",
}
OUTBOX_CONNECTION_SECRET_KEYS = {
    "database-url",
    "redis-backend-url",
    "rate-limit-storage-uri",
    "nats-url",
    "nats-auth-token",
}
OUTBOX_APPLICATION_SECRET_KEYS = {
    "jwt-secret",
    "jwt-rsa-private-key",
    "internal-hmac-secret",
    "ws-hub-internal-secret",
    "csrf-hmac-secret",
    "spicedb-preshared-key",
    "audit-log-secret",
    "token-hmac-secret",
    "idempotency-hmac-secret",
    "mfa-email-delivery-keks",
}
GATEWAY_CONNECTION_SECRET_KEYS = {"redis-gateway-url", "redis-revocation-url"}
GATEWAY_APPLICATION_SECRET_KEYS = {"jwt-secret", "internal-hmac-secret"}
FILE_PROCESSOR_CONNECTION_SECRET_KEYS = {"redis-revocation-url"}
FILE_PROCESSOR_APPLICATION_SECRET_KEYS = {
    "minio-access-key",
    "minio-secret-key",
    "internal-hmac-secret",
    "jwt-rsa-public-key",
    "temporal-api-key",
}
WS_HUB_CONNECTION_SECRET_KEYS = {
    "nats-url",
    "nats-auth-token",
    "redis-backend-url",
    "redis-revocation-url",
}
WS_HUB_APPLICATION_SECRET_KEYS = {"ws-hub-internal-secret"}


def _assert_readonly_secret_mounts(
    pod_spec: dict,
    container: dict,
    connection_secret: str,
    application_secret: str,
    connection_keys: set[str],
    application_keys: set[str],
) -> None:
    volumes = {volume["name"]: volume for volume in pod_spec.get("volumes", [])}
    mounts = {mount["name"]: mount for mount in container.get("volumeMounts", [])}
    expected = {
        "secret-connections": (connection_secret, connection_keys),
        "secret-application": (application_secret, application_keys),
    }
    if connection_secret == application_secret:
        union_keys = connection_keys | application_keys
        secret_volume = volumes["secret-connections"]
        assert "secret-application" not in volumes
        assert "secret-application" not in mounts
        secret = secret_volume["secret"]
        assert secret["secretName"] == connection_secret
        assert secret["defaultMode"] == 0o440
        items = secret["items"]
        assert isinstance(items, list)
        assert len(items) == len(union_keys)
        assert all(isinstance(item, dict) for item in items)
        assert {(item.get("key"), item.get("path")) for item in items} == {
            (key, key) for key in union_keys
        }
        matching_volumes = [
            volume
            for volume in volumes.values()
            if volume.get("secret", {}).get("secretName") == connection_secret
        ]
        assert matching_volumes == [secret_volume]
        mount = mounts["secret-connections"]
        assert mount["mountPath"] == f"/run/secrets/{connection_secret}"
        assert mount["readOnly"] is True
        assert "subPath" not in mount
        matching_mounts = [
            item
            for item in container.get("volumeMounts", [])
            if item.get("mountPath") == f"/run/secrets/{connection_secret}"
        ]
        assert matching_mounts == [mount]
        return
    for volume_name, (secret_name, expected_keys) in expected.items():
        volume = volumes[volume_name]
        secret = volume["secret"]
        assert secret["secretName"] == secret_name
        assert secret["defaultMode"] == 0o440
        items = secret["items"]
        assert isinstance(items, list)
        assert len(items) == len(expected_keys)
        assert all(isinstance(item, dict) for item in items)
        assert {(item.get("key"), item.get("path")) for item in items} == {
            (key, key) for key in expected_keys
        }
        mount = mounts[volume_name]
        assert mount["mountPath"] == f"/run/secrets/{secret_name}"
        assert mount["readOnly"] is True
        assert "subPath" not in mount


def test_rendered_helm_services_and_scalers_target_real_pods() -> None:
    helm = shutil.which("helm")
    if helm is None:
        pytest.skip("Helm is not installed")  # QUALITY-123 @egorribun

    command = [
        helm,
        "template",
        "contract",
        str(ROOT / "charts" / "university-ecosystem"),
        *_helm_skip_dep_flag(helm),
        "--set-string",
        "global.environment=development",
        "--set",
        "global.imageTag=contract-sha",
        "--set",
        "fileProcessor.enabled=true",
        "--set",
        "gateway.config.jwtSecret=ci-placeholder",
        "--set",
        "backend.config.jwtPrivateKeyPEM=ci-placeholder",
        "--set",
        "backend.config.internalHMACSecret=ci-placeholder",
        "--set",
        "backend.config.wsHubInternalSecret=ci-placeholder",
        "--set",
        "backend.config.csrfHMACSecret=ci-placeholder",
        "--set",
        "backend.config.spicedbPresharedKey=ci-placeholder",
        "--set",
        "backend.config.auditLogSecret=ci-placeholder",
        "--set",
        "backend.config.tokenHMACSecret=ci-placeholder",
        "--set",
        "backend.config.idempotencyHMACSecret=ci-placeholder",
        "--set-string",
        "backend.config.mfaTotpEncryptionKeys=test-key:ci-placeholder",
        "--set-string",
        "backend.config.mfaTotpActiveEncryptionKeyId=test-key",
        "--set-string",
        "backend.config.mfaEmailOtpHMACKeys=test-key:ci-placeholder",
        "--set-string",
        "backend.config.mfaEmailOtpActiveHMACKeyId=test-key",
        "--set-string",
        "backend.config.mfaEmailDeliveryKEKs=test-key:ci-placeholder",
        "--set-string",
        "backend.config.mfaEmailDeliveryActiveKEKId=test-key",
        "--set-string",
        "backend.config.mfaTrustedDeviceHMACKeys=test-key:ci-placeholder",
        "--set-string",
        "backend.config.mfaTrustedDeviceActiveHMACKeyId=test-key",
        "--set",
        "fileProcessor.config.rsaPublicKeyPEM=ci-placeholder",
        "--set",
        "fileProcessor.config.minioAccessKey=ci-placeholder",
        "--set",
        "fileProcessor.config.minioSecretKey=ci-placeholder",
        "--set",
        "fileProcessor.config.temporalAPIKey=ci-placeholder",
        "--set",
        "keda.enabled=true",
        "--set",
        "hibernation.enabled=true",
        "--set",
        "ingress.enabled=true",
    ]
    rendered = subprocess.run(  # noqa: S603 - fixed Helm contract command
        command,
        check=True,
        capture_output=True,
        text=True,
        encoding="utf-8",
    ).stdout
    resources = [item for item in yaml.safe_load_all(rendered) if item]
    connections_secret = "university-connections"
    application_secret = "contract-secrets"
    trigger_auth = next(
        item
        for item in resources
        if item.get("kind") == "TriggerAuthentication"
        and item["metadata"]["name"]
        == "contract-university-ecosystem-trigger-auth-postgresql"
    )
    assert trigger_auth["metadata"]["namespace"] == "default"
    assert trigger_auth["spec"]["secretTargetRef"] == [
        {
            "parameter": "connection",
            "name": connections_secret,
            "key": "keda-postgresql-url",
        }
    ]
    outbox_scaler = next(
        item
        for item in resources
        if item.get("kind") == "ScaledObject"
        and item["metadata"]["name"] == "contract-university-ecosystem-outbox-worker"
    )
    postgresql_trigger = next(
        trigger
        for trigger in outbox_scaler["spec"]["triggers"]
        if trigger["type"] == "postgresql"
    )
    assert postgresql_trigger["authenticationRef"] == {
        "name": trigger_auth["metadata"]["name"]
    }
    assert "connectionFromEnv" not in postgresql_trigger["metadata"]
    # The only CronJob this render may contain is the daily partition retention job.
    assert {
        item["metadata"]["name"] for item in resources if item.get("kind") == "CronJob"
    } == {"contract-university-ecosystem-partition-maintenance"}
    migration = next(
        item
        for item in resources
        if item.get("kind") == "Job"
        and item["metadata"]["name"] == "contract-university-ecosystem-migrate"
    )
    assert migration["metadata"]["annotations"]["helm.sh/hook"] == (
        "pre-install,pre-upgrade"
    )
    migration_spec = migration["spec"]["template"]["spec"]
    assert migration_spec["automountServiceAccountToken"] is False
    migration_container = migration_spec["containers"][0]
    assert migration_container["command"] == [
        "sh",
        "-c",
        "alembic upgrade head && python -m app.services.partition_manager",
    ]
    assert migration_container["image"].endswith(":contract-sha")
    migration_env = {entry["name"]: entry for entry in migration_container["env"]}
    # The chart's own Secret does not exist yet at pre-install time, so the job
    # reads its keys from a hook copy of it.
    migration_secret = f"{application_secret}-migration"
    _assert_secret_file_values(
        migration_env,
        connections_secret,
        {
            "DATABASE_URL": "migration-database-url",
            "RATE_LIMIT_STORAGE_URI": "rate-limit-storage-uri",
            "REVOCATION_REDIS_URL": "redis-revocation-url",
        },
    )
    _assert_secret_file_values(
        migration_env,
        migration_secret,
        {
            "SECRET_KEY": "jwt-secret",
            "AUDIT_LOG_SECRET": "audit-log-secret",
            "IDEMPOTENCY_HMAC_SECRET": "idempotency-hmac-secret",
            "INTERNAL_AUTH_TOKEN": "ws-hub-internal-secret",
            "INTERNAL_HMAC_SECRET": "internal-hmac-secret",
            "SPICEDB_PRESHARED_KEY": "spicedb-preshared-key",
            "MFA_TOTP_ENCRYPTION_KEYS": "mfa-totp-encryption-keys",
            "TOKEN_HMAC_SECRET": "token-hmac-secret",
            "WS_HUB_INTERNAL_SECRET": "ws-hub-internal-secret",
        },
    )
    assert migration_env["MFA_TOTP_ACTIVE_ENCRYPTION_KEY_ID"]["value"] == "test-key"
    _assert_readonly_secret_mounts(
        migration_spec,
        migration_container,
        connections_secret,
        migration_secret,
        MIGRATION_CONNECTION_SECRET_KEYS,
        MIGRATION_APPLICATION_SECRET_KEYS,
    )
    assert migration_env["RATE_LIMIT_STORAGE_BACKEND"]["value"] == "redis"
    assert migration_env["ENVIRONMENT"]["value"] == "development"
    assert migration_container["securityContext"]["readOnlyRootFilesystem"] is True
    deployments = {
        item["metadata"]["name"]: item
        for item in resources
        if item.get("kind") == "Deployment"
    }
    pod_workloads = [
        item
        for item in resources
        if item.get("kind") in {"Deployment", "StatefulSet", "DaemonSet"}
    ]
    ingress = next(item for item in resources if item.get("kind") == "Ingress")
    api_rule = next(
        rule
        for rule in ingress["spec"]["rules"]
        if rule["host"] == "api.university.example.com"
    )
    api_service = api_rule["http"]["paths"][0]["backend"]["service"]
    assert api_service["name"] == "contract-university-ecosystem-gateway"
    assert api_service["port"]["number"] == 8080

    backend = deployments["contract-university-ecosystem-backend"]
    backend_pod_spec = backend["spec"]["template"]["spec"]
    backend_container = backend_pod_spec["containers"][0]
    backend_env = {entry["name"]: entry for entry in backend_container["env"]}
    _assert_secret_file_values(
        backend_env,
        connections_secret,
        {
            "DATABASE_URL": "database-url",
            "CACHE_REDIS_URL": "redis-backend-url",
            "RATE_LIMIT_STORAGE_URI": "rate-limit-storage-uri",
            "REVOCATION_REDIS_URL": "redis-revocation-url",
            "NATS_URL": "nats-url",
            "NATS_AUTH_TOKEN": "nats-auth-token",
        },
    )
    _assert_readonly_secret_mounts(
        backend_pod_spec,
        backend_container,
        connections_secret,
        application_secret,
        BACKEND_CONNECTION_SECRET_KEYS,
        BACKEND_APPLICATION_SECRET_KEYS,
    )
    assert backend_env["RATE_LIMIT_STORAGE_BACKEND"]["value"] == "redis"
    assert backend_env["ENVIRONMENT"]["value"] == "development"
    _assert_secret_file_values(
        backend_env, application_secret, {"SECRET_KEY": "jwt-secret"}
    )
    assert backend_env["JWT_PRIVATE_KEY_PATH"]["value"] == (
        f"/run/secrets/{application_secret}/jwt-rsa-private-key"
    )
    assert backend_env["ALGORITHM"]["value"] == "RS256"
    _assert_secret_file_values(
        backend_env,
        application_secret,
        {
            "INTERNAL_HMAC_SECRET": "internal-hmac-secret",
            "WS_HUB_INTERNAL_SECRET": "ws-hub-internal-secret",
            "INTERNAL_AUTH_TOKEN": "ws-hub-internal-secret",
            "CSRF_HMAC_SECRET": "csrf-hmac-secret",
            "SPICEDB_PRESHARED_KEY": "spicedb-preshared-key",
            "AUDIT_LOG_SECRET": "audit-log-secret",
            "TOKEN_HMAC_SECRET": "token-hmac-secret",
            "IDEMPOTENCY_HMAC_SECRET": "idempotency-hmac-secret",
            "MFA_TOTP_ENCRYPTION_KEYS": "mfa-totp-encryption-keys",
            "MFA_EMAIL_OTP_HMAC_KEYS": "mfa-email-otp-hmac-keys",
            "MFA_EMAIL_OTP_ACTIVE_HMAC_KEY_ID": "mfa-email-otp-active-hmac-key-id",
            "MFA_EMAIL_DELIVERY_KEKS": "mfa-email-delivery-keks",
            "MFA_EMAIL_DELIVERY_ACTIVE_KEK_ID": "mfa-email-delivery-active-kek-id",
            "MFA_TRUSTED_DEVICE_HMAC_KEYS": "mfa-trusted-device-hmac-keys",
            "MFA_TRUSTED_DEVICE_ACTIVE_HMAC_KEY_ID": "mfa-trusted-device-active-hmac-key-id",
        },
    )
    assert backend_env["MFA_TOTP_ACTIVE_ENCRYPTION_KEY_ID"]["value"] == "test-key"
    backend_volumes = backend["spec"]["template"]["spec"]["volumes"]
    assert any(
        volume.get("secret", {}).get("secretName") == "contract-secrets"
        for volume in backend_volumes
    )
    gateway = deployments["contract-university-ecosystem-gateway"]
    gateway_pod_spec = gateway["spec"]["template"]["spec"]
    gateway_container = gateway_pod_spec["containers"][0]
    gateway_env = {entry["name"]: entry for entry in gateway_container["env"]}
    _assert_readonly_secret_mounts(
        gateway_pod_spec,
        gateway_container,
        connections_secret,
        application_secret,
        GATEWAY_CONNECTION_SECRET_KEYS,
        GATEWAY_APPLICATION_SECRET_KEYS,
    )
    _assert_secret_file_values(
        gateway_env,
        connections_secret,
        {
            "REDIS_URL": "redis-gateway-url",
            "REVOCATION_REDIS_URL": "redis-revocation-url",
        },
    )
    _assert_secret_file_values(
        gateway_env,
        application_secret,
        {
            "JWT_SECRET": "jwt-secret",
            "INTERNAL_HMAC_SECRET": "internal-hmac-secret",
            "FILE_PROCESSING_CAPABILITY_SECRET": "internal-hmac-secret",
        },
    )
    assert gateway_env["JWT_AUDIENCE"]["value"] == "university-ecosystem-api"
    assert gateway_env["VITE_ENVIRONMENT"]["value"] == "development"
    assert gateway_env["GRPC_USE_TLS"]["value"] == "false"
    assert gateway_env["OTEL_EXPORTER_OTLP_ENDPOINT"]["value"] == (
        "otel-collector:4317"
    )
    assert gateway_env["JWKS_ENDPOINT"]["value"] == (
        "http://contract-university-ecosystem-backend:8000/.well-known/jwks.json"
    )
    ws_hub = deployments["contract-university-ecosystem-ws-hub"]
    ws_hub_pod_spec = ws_hub["spec"]["template"]["spec"]
    ws_hub_container = ws_hub_pod_spec["containers"][0]
    ws_hub_env = {entry["name"]: entry for entry in ws_hub_container["env"]}
    _assert_readonly_secret_mounts(
        ws_hub_pod_spec,
        ws_hub_container,
        connections_secret,
        application_secret,
        WS_HUB_CONNECTION_SECRET_KEYS,
        WS_HUB_APPLICATION_SECRET_KEYS,
    )
    _assert_secret_file_values(
        ws_hub_env,
        connections_secret,
        {
            "NATS_URL": "nats-url",
            "NATS_AUTH_TOKEN": "nats-auth-token",
            "REDIS_URL": "redis-backend-url",
            "REVOCATION_REDIS_URL": "redis-revocation-url",
        },
    )
    _assert_secret_file_values(
        ws_hub_env,
        application_secret,
        {
            "WS_HUB_INTERNAL_SECRET": "ws-hub-internal-secret",
            "INTERNAL_AUTH_TOKEN": "ws-hub-internal-secret",
        },
    )
    assert ws_hub_env["ENABLE_JETSTREAM"]["value"] == "true"
    outbox = deployments["contract-university-ecosystem-outbox-worker"]
    outbox_pod_spec = outbox["spec"]["template"]["spec"]
    outbox_container = outbox_pod_spec["containers"][0]
    outbox_env = {entry["name"]: entry for entry in outbox_container["env"]}
    _assert_readonly_secret_mounts(
        outbox_pod_spec,
        outbox_container,
        connections_secret,
        application_secret,
        OUTBOX_CONNECTION_SECRET_KEYS,
        OUTBOX_APPLICATION_SECRET_KEYS,
    )
    _assert_secret_file_values(
        outbox_env,
        connections_secret,
        {
            "DATABASE_URL": "database-url",
            "CACHE_REDIS_URL": "redis-backend-url",
            "RATE_LIMIT_STORAGE_URI": "rate-limit-storage-uri",
            "NATS_URL": "nats-url",
            "NATS_AUTH_TOKEN": "nats-auth-token",
        },
    )
    assert "KEDA_POSTGRESQL_CONNECTION" not in outbox_env
    assert outbox_env["RATE_LIMIT_STORAGE_BACKEND"]["value"] == "redis"
    assert outbox_env["APP_PROCESS_ROLE"]["value"] == "outbox-worker"
    assert outbox_env["REVOCATION_REDIS_ACCESS_ENABLED"]["value"] == "false"
    assert "REVOCATION_REDIS_URL" not in outbox_env
    assert outbox_env["ENVIRONMENT"]["value"] == "development"
    _assert_secret_file_values(
        outbox_env, application_secret, {"SECRET_KEY": "jwt-secret"}
    )
    assert outbox_env["JWT_PRIVATE_KEY_PATH"]["value"] == (
        f"/run/secrets/{application_secret}/jwt-rsa-private-key"
    )
    _assert_secret_file_values(
        outbox_env,
        application_secret,
        {
            "INTERNAL_HMAC_SECRET": "internal-hmac-secret",
            "WS_HUB_INTERNAL_SECRET": "ws-hub-internal-secret",
            "CSRF_HMAC_SECRET": "csrf-hmac-secret",
            "SPICEDB_PRESHARED_KEY": "spicedb-preshared-key",
            "AUDIT_LOG_SECRET": "audit-log-secret",
            "TOKEN_HMAC_SECRET": "token-hmac-secret",
            "IDEMPOTENCY_HMAC_SECRET": "idempotency-hmac-secret",
            "MFA_EMAIL_DELIVERY_KEKS": "mfa-email-delivery-keks",
        },
    )
    file_processor = deployments["contract-university-ecosystem-file-processor"]
    file_processor_pod_spec = file_processor["spec"]["template"]["spec"]
    file_processor_container = file_processor_pod_spec["containers"][0]
    file_processor_env = {
        entry["name"]: entry for entry in file_processor_container["env"]
    }
    _assert_readonly_secret_mounts(
        file_processor_pod_spec,
        file_processor_container,
        connections_secret,
        application_secret,
        FILE_PROCESSOR_CONNECTION_SECRET_KEYS,
        FILE_PROCESSOR_APPLICATION_SECRET_KEYS,
    )
    _assert_secret_file_values(
        file_processor_env,
        connections_secret,
        {
            # Its only connection Secret value is the revocation store's.
            "FP_REVOCATION_REDIS_URL": "redis-revocation-url",
        },
    )
    _assert_secret_file_values(
        file_processor_env,
        application_secret,
        {
            "FP_MINIO_ACCESS_KEY": "minio-access-key",
            "FP_MINIO_SECRET_KEY": "minio-secret-key",
            "FP_PROCESSING_CAPABILITY_SECRET": "internal-hmac-secret",
        },
    )
    assert file_processor_env["FP_TEMPORAL_API_KEY_FILE"]["value"] == (
        f"/run/secrets/{application_secret}/temporal-api-key"
    )
    assert file_processor_env["FP_RSA_PUBLIC_KEY_FILE"]["value"] == (
        f"/run/secrets/{application_secret}/jwt-rsa-public-key"
    )
    assert file_processor_env["FP_ENVIRONMENT"]["value"] == "development"
    assert file_processor_env["FP_OTLP_ENDPOINT"]["value"] == ("otel-collector:4317")
    assert file_processor_env["FP_OTLP_INSECURE"]["value"] == "true"
    assert file_processor_env["FP_TEMPORAL_TLS_DISABLED"]["value"] == "true"
    assert file_processor_env["FP_MINIO_SECURE"]["value"] == "false"

    for item in resources:
        if item.get("kind") == "Service" and (
            selector := item.get("spec", {}).get("selector", {})
        ).get("app.kubernetes.io/component"):
            assert any(
                selector.items()
                <= workload["spec"]["template"]["metadata"]["labels"].items()
                for workload in pod_workloads
            ), item["metadata"]["name"]
        if item.get("kind") == "ScaledObject":
            target = item["spec"]["scaleTargetRef"]
            assert target["kind"] == "Deployment"
            assert target["name"] in deployments, target["name"]

    for deployment in deployments.values():
        for container in deployment["spec"]["template"]["spec"]["containers"]:
            assert not container["image"].startswith("/"), container["image"]
            assert container["image"].endswith(":contract-sha"), container["image"]

    merged_secret_command = [
        helm,
        "template",
        "contract",
        str(ROOT / "charts" / "university-ecosystem"),
        *_helm_skip_dep_flag(helm),
        "--set-string",
        "global.environment=development",
        "--set",
        "global.imageTag=contract-sha",
        "--set",
        "keda.enabled=true",
        "--set",
        "hibernation.enabled=true",
        "--set",
        "ingress.enabled=true",
        "--set",
        f"connections.existingSecret={connections_secret}",
        "--set",
        f"applicationSecrets.existingSecret={connections_secret}",
    ]
    merged_secret_rendered = subprocess.run(  # noqa: S603 - fixed Helm contract command
        merged_secret_command,
        check=True,
        capture_output=True,
        text=True,
        encoding="utf-8",
    ).stdout
    merged_secret_resources = [
        item for item in yaml.safe_load_all(merged_secret_rendered) if item
    ]
    merged_backend = next(
        item
        for item in merged_secret_resources
        if item.get("kind") == "Deployment"
        and item["metadata"]["name"] == "contract-university-ecosystem-backend"
    )
    _assert_readonly_secret_mounts(
        merged_backend["spec"]["template"]["spec"],
        merged_backend["spec"]["template"]["spec"]["containers"][0],
        connections_secret,
        connections_secret,
        BACKEND_CONNECTION_SECRET_KEYS,
        BACKEND_APPLICATION_SECRET_KEYS,
    )


def test_helm_supports_an_externally_managed_application_secret() -> None:
    helm = shutil.which("helm")
    if helm is None:
        pytest.skip("Helm is not installed")  # QUALITY-123 @egorribun

    release_name = "external"
    existing_application_secret = "managed-application-secrets"
    rendered = subprocess.run(  # noqa: S603 - fixed Helm contract command
        [
            helm,
            "template",
            release_name,
            str(ROOT / "charts" / "university-ecosystem"),
            *_helm_skip_dep_flag(helm),
            "--set-string",
            "global.environment=development",
            "--set",
            f"applicationSecrets.existingSecret={existing_application_secret}",
            "--set",
            "backup.enabled=true",
        ],
        check=True,
        capture_output=True,
        text=True,
        encoding="utf-8",
    ).stdout
    resources = [item for item in yaml.safe_load_all(rendered) if item]
    application_secret_helper = (
        ROOT / "charts" / "university-ecosystem" / "templates" / "_helpers.tpl"
    ).read_text(encoding="utf-8")
    assert (
        'default (printf "%s-secrets" .Release.Name) '
        ".Values.applicationSecrets.existingSecret"
    ) in application_secret_helper
    application_secret_names = {
        f"{release_name}-secrets",
        existing_application_secret,
    }
    secret_resources = [item for item in resources if item.get("kind") == "Secret"]
    assert not any(
        item.get("metadata", {}).get("name") in application_secret_names
        for item in secret_resources
    )
    chart_values = yaml.safe_load(
        (ROOT / "charts" / "university-ecosystem" / "values.yaml").read_text(
            encoding="utf-8"
        )
    )
    assert chart_values["nats"]["natsBox"]["enabled"] is False
    assert not secret_resources
    assert not any(
        item.get("kind") == "ConfigMap"
        and item["metadata"]["name"].endswith("-backup-scripts")
        for item in resources
    )

    backup = next(item for item in resources if item.get("kind") == "CronJob")
    pod_spec = backup["spec"]["jobTemplate"]["spec"]["template"]["spec"]
    assert pod_spec["serviceAccountName"] == "external-backup"
    assert pod_spec["automountServiceAccountToken"] is False
    dump = pod_spec["initContainers"][0]
    upload = pod_spec["containers"][0]
    assert "pg_dump" in " ".join(dump["command"] + dump["args"])
    assert "rclone copyto" in " ".join(upload["command"] + upload["args"])
    dump_env = {entry["name"]: entry for entry in dump["env"]}
    assert dump_env["DATABASE_URL"]["valueFrom"]["secretKeyRef"] == {
        "name": "university-connections",
        "key": "backup-database-url",
    }
    upload_env = {entry["name"]: entry for entry in upload["env"]}
    for variable, key in {
        "RCLONE_CONFIG_BACKUP_ACCESS_KEY_ID": "minio-access-key",
        "RCLONE_CONFIG_BACKUP_SECRET_ACCESS_KEY": "minio-secret-key",  # pragma: allowlist secret
    }.items():
        assert upload_env[variable]["valueFrom"]["secretKeyRef"] == {
            "name": "managed-application-secrets",
            "key": key,
        }
    assert pod_spec["securityContext"]["runAsNonRoot"] is True
    for container in [dump, upload]:
        assert container["securityContext"]["readOnlyRootFilesystem"] is True
        assert container["securityContext"]["allowPrivilegeEscalation"] is False
        assert container["securityContext"]["capabilities"]["drop"] == ["ALL"]

    backup_policy = next(
        item
        for item in resources
        if item.get("kind") == "NetworkPolicy"
        and item["metadata"]["name"] == "external-backup-policy"
    )
    allowed_ports = {
        port["port"]
        for rule in backup_policy["spec"]["egress"]
        for port in rule.get("ports", [])
    }
    assert {53, 443, 5432, 9000} <= allowed_ports

    deployments = [item for item in resources if item.get("kind") == "Deployment"]
    mounted_secret_names = [
        volume["secret"]["secretName"]
        for deployment in deployments
        for volume in deployment["spec"]["template"]["spec"].get("volumes", [])
        if "secret" in volume
    ]
    assert existing_application_secret in mounted_secret_names
    external_backend = next(
        deployment
        for deployment in deployments
        if deployment["metadata"]["name"] == "external-university-ecosystem-backend"
    )
    external_pod_spec = external_backend["spec"]["template"]["spec"]
    _assert_readonly_secret_mounts(
        external_pod_spec,
        external_pod_spec["containers"][0],
        "university-connections",
        existing_application_secret,
        BACKEND_CONNECTION_SECRET_KEYS,
        BACKEND_APPLICATION_SECRET_KEYS,
    )


def _production_render_command(helm: str) -> list[str]:
    return [
        helm,
        "template",
        "production",
        str(ROOT / "charts" / "university-ecosystem"),
        *_helm_skip_dep_flag(helm),
        "--values",
        str(ROOT / "charts" / "university-ecosystem" / "values-staging.yaml"),
        *_resolved_staging_args(),
        "--set-string",
        "backend.config.mfaTotpActiveEncryptionKeyId=totp-active-contract",
        "--set",
        "internalHttpMTLS.enabled=true",
        "--set-string",
        "global.environment=production",
        "--set-string",
        "ingress.issuer.kind=ClusterIssuer",
        "--set-string",
        "ingress.issuer.name=letsencrypt-prod",
    ]


@pytest.mark.parametrize(
    ("override", "expected_error"),
    [
        ("gateway.config.grpcUseTLS=false", "gateway.config.grpcUseTLS=true"),
        (
            "fileProcessor.config.minioSecure=false",
            "fileProcessor.config.minioSecure=true",
        ),
        (
            "fileProcessor.config.temporalTLSDisabled=true",
            "fileProcessor.config.temporalTLSDisabled=false",
        ),
        (
            "fileProcessor.config.otlpInsecure=true",
            "fileProcessor.config.otlpInsecure=false",
        ),
    ],
)
def test_helm_production_render_rejects_plaintext_data_planes(
    override: str, expected_error: str
) -> None:
    helm = shutil.which("helm")
    if helm is None:
        pytest.skip("Helm is not installed")  # QUALITY-123 @egorribun

    insecure = subprocess.run(  # noqa: S603 - fixed Helm contract command
        [*_production_render_command(helm), "--set", override],
        check=False,
        capture_output=True,
        text=True,
        encoding="utf-8",
    )
    assert insecure.returncode != 0
    assert expected_error in insecure.stderr


def test_helm_production_render_accepts_secure_data_planes() -> None:
    helm = shutil.which("helm")
    if helm is None:
        pytest.skip("Helm is not installed")  # QUALITY-123 @egorribun

    secure = subprocess.run(  # noqa: S603 - fixed Helm contract command
        _production_render_command(helm),
        check=False,
        capture_output=True,
        text=True,
        encoding="utf-8",
    )
    assert secure.returncode == 0, secure.stderr


def test_non_root_python_images_create_the_declared_home_directory() -> None:
    for relative_path in ("backend.Dockerfile",):
        dockerfile = _read(relative_path)
        useradd = next(line for line in dockerfile.splitlines() if "useradd" in line)

        assert "--home-dir /home/app" in useradd
        assert "--create-home" in useradd
        assert "--no-create-home" not in useradd


def test_caddy_plugin_dependency_is_version_pinned() -> None:
    dockerfile = _read("services/caddy/Dockerfile")
    go_mod = _read("services/caddy/go.mod")

    # The plugin version is committed in go.mod; xcaddy no longer resolves
    # the graph while the image is built.
    assert "xcaddy" not in dockerfile
    assert "go install" not in dockerfile
    builder_stage = dockerfile.split("FROM caddy:", maxsplit=1)[0]
    # The pinned files come from the verified mirror (ADR-059).
    assert "/ca-certificates-20261020-r0.apk" in builder_stage
    assert "ca-certificates-20260909-r0" not in builder_stage
    assert "/git-2.54.1-r0.apk" in builder_stage
    assert "github.com/mholt/caddy-ratelimit v0.1.0" in go_mod
    assert "github.com/caddyserver/caddy/v2 v2.11.7" in go_mod
    for caddyfile in ("services/caddy/Caddyfile", "infrastructure/Caddyfile"):
        assert "rate_limit @ws_upgrade" in _read(caddyfile), caddyfile


def test_caddy_build_uses_matching_current_builder_and_runtime_images() -> None:
    dockerfile = _read("services/caddy/Dockerfile")
    full_caddy = _compose("docker-compose.full.yml")["services"]["caddy"]

    assert "golang:1.27.5-alpine3.24@sha256:" in dockerfile
    runtime_image = (
        "FROM caddy:2.11.7-alpine@sha256:"
        "d8542f48d34a9cf4e4c11a478865229840e87e4c96ea3f439101f31a5d35f75f"
    )
    assert runtime_image in dockerfile
    runtime_stage = dockerfile.split(runtime_image, maxsplit=1)[1]
    assert "ARG CADDY_VERSION=2.11.7" in dockerfile
    # The selected security floors live in the committed build go.mod.
    go_mod = _read("services/caddy/go.mod")
    assert "golang.org/x/net => golang.org/x/net v0.64.0" in go_mod
    assert "golang.org/x/text => golang.org/x/text v0.42.0" in go_mod
    assert "google.golang.org/grpc => google.golang.org/grpc v1.83.2" in go_mod
    assert "go build" in dockerfile
    assert "-mod=readonly" in dockerfile
    assert re.search(r"&& apk add --no-cache --no-network \\\s+", runtime_stage)
    assert "apk update" not in runtime_stage
    for package in (
        "libapk-3.0.13-r0",
        "apk-tools-3.0.13-r0",
        "libcrypto3-3.5.10-r0",
        "libssl3-3.5.10-r0",
        "busybox-1.37.0-r34",
        "busybox-binsh-1.37.0-r34",
        "ssl_client-1.37.0-r34",
        "c-ares-1.34.9-r0",
        "brotli-libs-1.2.1-r0",
        "libcurl-8.23.0-r0",
        "curl-8.23.0-r0",
    ):
        assert f"/{package}.apk" in runtime_stage
    # CVE-2025-60876/CVE-2026-124747/CVE-2026-38755: r30 to r33 are vulnerable or
    # withdrawn; r32 and r35 are Alpine 3.24 revisions, which the 3.23 index lacks.
    for package in ("busybox", "busybox-binsh", "ssl_client"):
        for rejected in ("r30", "r31", "r32", "r33", "r35"):
            assert f"{package}-1.37.0-{rejected}" not in dockerfile
    assert "apk upgrade" not in dockerfile
    assert "build" in full_caddy
    assert full_caddy["build"]["context"] == "./services/caddy"
    assert full_caddy["build"]["dockerfile"] == "Dockerfile"
    assert "image" not in full_caddy


@pytest.mark.parametrize(
    ("workflow_name", "job_id", "job_name", "job_timeout", "smoke_script"),
    [
        (
            "visual-audit.yml",
            "visual-audit",
            "Axe a11y audit on Linux",
            30,
            "authenticated-visual-audit.mjs",
        ),
        (
            "admin-smoke-monitoring.yml",
            "admin-smoke",
            "Admin React",  # The workflow's #418 suffix is a YAML comment.
            30,
            "admin-visual-smoke.mjs",
        ),
        (
            "unauthenticated-routes-smoke.yml",
            "unauthed-smoke",
            "Unauthenticated routes smoke (theme=${{ matrix.theme }})",
            20,
            "unauthenticated-routes-smoke.mjs",
        ),
    ],
)
def test_ci_caddy_smokes_use_the_pinned_project_runtime(
    workflow_name: str,
    job_id: str,
    job_name: str,
    job_timeout: int,
    smoke_script: str,
) -> None:
    """Smoke the patched checkout image, never the unpatched upstream runtime."""
    workflow = yaml.safe_load(_read(f".github/workflows/{workflow_name}"))
    job = workflow["jobs"][job_id]
    steps = job["steps"]
    builds = [
        step
        for step in steps
        if step.get("uses", "").startswith("docker/build-push-action@")
    ]
    assert len(builds) == 1, f"{workflow_name} must build the project Caddy runtime"
    build = builds[0]
    assert build["uses"] == (
        "docker/build-push-action@c3c9e263c25d99ce0380d002d59b67737d91b0dc"
    )
    assert "if" not in build
    assert build.get("continue-on-error", False) is False
    assert 0 < build["timeout-minutes"] <= 10
    build_inputs = build["with"]
    image = "university-ecosystem/caddy:${{ github.sha }}"
    assert build_inputs["context"] == "services/caddy"
    assert build_inputs["file"] == "services/caddy/Dockerfile"
    assert build_inputs["tags"] == image
    assert build_inputs["platforms"] == "linux/amd64"
    assert build_inputs["load"] is True
    assert build_inputs["push"] is False
    assert build_inputs["cache-from"] == "type=gha,scope=university-caddy"
    assert "cache-to" not in build_inputs
    assert not {"build-args", "target", "secrets", "ssh", "allow"} & build_inputs.keys()
    assert (
        "org.opencontainers.image.revision=${{ github.sha }}"
        in build_inputs["labels"].splitlines()
    )

    checkout = next(
        step for step in steps if step.get("uses", "").startswith("actions/checkout@")
    )
    assert checkout["with"]["persist-credentials"] is False
    assert checkout["with"].get("ref", "${{ github.sha }}") == "${{ github.sha }}"
    buildx = next(
        step
        for step in steps
        if step.get("uses", "").startswith("docker/setup-buildx-action@")
    )
    assert buildx["uses"] == (
        "docker/setup-buildx-action@f87e5991a6d7451dcb8d9637bfbc97413f497069"
    )
    start = next(step for step in steps if step.get("name") == "Start Caddy ingress")
    assert steps.index(checkout) < steps.index(buildx) < steps.index(build)
    assert steps.index(build) < steps.index(start)
    assert "if" not in start
    assert start.get("continue-on-error", False) is False
    assert start.get("env", {}).get("IMAGE_TAG") == "${{ github.sha }}"

    start_script = start["run"]
    commands = [
        shlex.split(line)
        for line in start_script.replace("\\\n", " ").splitlines()
        if line.strip().startswith("docker run ")
    ]
    assert len(commands) == 1
    command = commands[0]
    assert command[-1] == "university-ecosystem/caddy:${IMAGE_TAG}"
    assert "--pull=never" in command
    assert command[command.index("--network") + 1] == "host"
    assert command[command.index("--name") + 1] == "caddy"
    assert "${RUNNER_TEMP}/Caddyfile:/etc/caddy/Caddyfile:ro" in command
    assert 'cat > "${RUNNER_TEMP}/Caddyfile" <<' in start_script
    assert 'chmod 0444 "${RUNNER_TEMP}/Caddyfile"' in start_script
    for argument in command:
        assert not argument.startswith(
            ("--user", "--privileged", "--cap-add", "--sysctl", "--entrypoint")
        )
        assert not argument.startswith("-u")
    runtime_users = re.findall(
        r"^USER\s+(.+)$", _read("services/caddy/Dockerfile"), re.MULTILINE
    )
    assert runtime_users[-1] == "100:101"

    origin = "http://localhost:8080"
    assert re.search(r"^\s*:8080\s*\{", start_script, re.MULTILINE)
    assert not re.search(r"^\s*:80\s*\{", start_script, re.MULTILINE)
    assert "reverse_proxy 127.0.0.1:8000" in start_script
    assert "reverse_proxy 127.0.0.1:3000" in start_script
    assert f"curl -sf {origin}/healthz" in start_script
    assert f"curl -sf {origin}/.well-known/jwks.json" in start_script
    assert "auto_https off" in start_script
    assert "admin off" in start_script

    backend = next(step for step in steps if step.get("name") == "Start backend")
    frontend_build = next(
        step for step in steps if "npm run build" in step.get("run", "")
    )
    frontend_start = next(
        step for step in steps if step.get("name") == "Start frontend Node SSR"
    )
    browser = next(
        step for step in steps if step.get("run") == f"node ./scripts/{smoke_script}"
    )
    backend_env = {
        **workflow.get("env", {}),
        **job.get("env", {}),
        **backend.get("env", {}),
    }
    for key in ("FRONTEND_ORIGIN", "FRONTEND_ORIGINS", "APP_BASE_URL"):
        assert backend_env.get(key) == origin
    assert frontend_build.get("env", {}).get("VITE_BACKEND_ORIGIN") == origin
    assert browser.get("env", {}).get("ORIGIN") == origin
    assert "--host 127.0.0.1 --port 8000" in backend["run"]
    assert frontend_start["env"]["PORT"] == "3000"
    assert backend_env.get("JWT_ISSUER") == "university-ecosystem"
    assert frontend_start["env"].get("JWT_ISSUER") == "university-ecosystem"
    assert job["name"] == job_name
    assert job["timeout-minutes"] == job_timeout
    if job_id == "unauthed-smoke":
        assert job["strategy"]["matrix"]["theme"] == ["light", "dark"]
        assert job["strategy"]["fail-fast"] is False

    workflows = "\n".join(
        path.read_text(encoding="utf-8")
        for path in (ROOT / ".github" / "workflows").glob("*.yml")
    )
    assert not re.search(r"(?<![/\w-])caddy:[^\s]+", workflows)


def test_default_caddy_config_references_only_compose_services() -> None:
    caddyfile = _read("services/caddy/Caddyfile")

    assert "frontend-stable" not in caddyfile
    assert "reverse_proxy frontend:3000" in caddyfile


def test_caddy_configs_expose_an_edge_local_health_endpoint() -> None:
    for relative_path in ("services/caddy/Caddyfile", "infrastructure/Caddyfile"):
        caddyfile = _read(relative_path)
        assert "handle /healthz" in caddyfile, relative_path
        assert 'respond "OK" 200' in caddyfile, relative_path


def test_base_and_full_compose_pin_the_same_valkey_minor() -> None:
    base = _compose("docker-compose.yml")["services"]["valkey"]
    full = _compose("docker-compose.full.yml")["services"]["redis"]

    assert (
        base["image"]
        == full["image"]
        == (
            "valkey/valkey:9.1.2-alpine@sha256:"
            "48332870af354a799964c0012ae1194a0bf2bf894eb508f945810596dc2d8d11"
        )
    )


def test_observability_stack_uses_alloy_instead_of_eol_promtail() -> None:
    services = _compose("docker-compose.observability.yml")["services"]
    alloy_config = _read("infrastructure/observability/alloy/config.alloy")

    assert "promtail" not in services
    assert services["alloy"]["image"] == (
        "grafana/alloy:v1.20.1@sha256:"
        "2aa2099af76c0098d4af7a4d6e48f86cb66dc1a000222ad927a1c67c6542d13f"
    )
    assert services["alloy"]["read_only"] is True
    assert services["alloy"]["cap_drop"] == ["ALL"]
    assert services["alloy"]["cap_add"] == ["DAC_OVERRIDE"]
    assert "no-new-privileges:true" in services["alloy"]["security_opt"]
    assert "discovery.docker" in alloy_config
    assert "loki.source.docker" in alloy_config
    assert 'url = "http://loki:3100/loki/api/v1/push"' in alloy_config


def test_observability_override_does_not_downgrade_shared_images() -> None:
    full_services = _compose("docker-compose.full.yml")["services"]
    observability_services = _compose("docker-compose.observability.yml")["services"]

    for service in ("grafana", "prometheus", "tempo", "loki"):
        assert (
            observability_services[service]["image"] == full_services[service]["image"]
        ), service


def test_distroless_telemetry_services_use_external_health_probes() -> None:
    for relative_path in ("docker-compose.yml", "docker-compose.full.yml"):
        services = _compose(relative_path)["services"]

        assert "healthcheck" not in services["tempo"]
        probe = services["tempo-healthprobe"]
        assert probe["network_mode"] == "service:tempo"
        assert probe["image"] == (
            "curlimages/curl:8.22.0@sha256:"
            "58adaa4e8dca9c988bae2aba4ab3434a0bb2da16bbe3f92dec39ec7785166777"
        )
        assert "http://localhost:3200/ready" in " ".join(probe["healthcheck"]["test"])


def test_observability_override_replaces_ports_and_binds_them_locally() -> None:
    source = _read("docker-compose.observability.yml")
    services = _compose("docker-compose.observability.yml")["services"]

    base = _compose("docker-compose.yml")["services"]
    republished = {
        name
        for name, service in services.items()
        if service.get("ports") and base.get(name, {}).get("ports")
    }
    assert republished == {"tempo"}
    assert source.count("ports: !override") == len(republished)
    for service_name in (
        "tempo",
        "loki",
        "alloy",
        "grafana",
        "prometheus",
    ):
        for binding in services[service_name]["ports"]:
            assert str(binding).startswith("127.0.0.1:"), (service_name, binding)


def test_only_the_caddy_edge_binds_compose_ports_on_all_interfaces() -> None:
    for path in ROOT.glob("docker-compose*.yml"):
        services = _compose(path.name).get("services", {})
        for service_name, service in services.items():
            if service_name == "caddy":
                continue
            for binding in service.get("ports", []):
                if isinstance(binding, dict):
                    assert binding.get("host_ip") == "127.0.0.1", (
                        path.name,
                        service_name,
                        binding,
                    )
                else:
                    assert str(binding).startswith("127.0.0.1:"), (
                        path.name,
                        service_name,
                        binding,
                    )


def test_infra_override_preserves_base_images_and_replaces_host_ports() -> None:
    source = _read("docker-compose.infra.yml")
    compose = yaml.safe_load(source.replace("!override", "").replace("!reset", ""))
    services = compose["services"]

    assert "caddy" not in services
    assert set(services["nats"]) == {"ports", "networks"}
    assert services["nats"]["networks"] == ["published_ports"]
    assert "ports: !override" in source


def test_nightly_compose_layers_base_before_its_overrides() -> None:
    workflow = _read(".github/workflows/nightly-full-gate.yml")
    expected = (
        "docker-compose.yml:docker-compose.infra.yml:docker-compose.go.yml:"
        "docker-compose.ci-loadtest.yml"
    )

    assert workflow.count(expected) == 2
    expected_flags = (
        "-f docker-compose.yml -f docker-compose.infra.yml -f "
        "docker-compose.go.yml -f docker-compose.ci-loadtest.yml"
    )
    assert workflow.count(expected_flags) == 2
    assert (
        "docker compose -f docker-compose.yml -f docker-compose.infra.yml\n"
        "          -f docker-compose.go.yml -f docker-compose.ci-loadtest.yml"
    ) in workflow
    assert "docker-compose.infra.yml:docker-compose.go.yml:docker-compose.yml" not in (
        workflow
    )


def test_primary_ci_validates_the_merged_load_test_compose_stack() -> None:
    workflow = _read(".github/workflows/ci.yml")
    block = workflow[
        workflow.index(
            "- name: Validate docker compose configuration"
        ) : workflow.index("  actionlint:")
    ]

    assert "docker compose -f docker-compose.yml config" in block
    assert (
        "docker compose -f docker-compose.yml -f docker-compose.infra.yml "
        "-f docker-compose.go.yml -f docker-compose.ci-loadtest.yml config"
    ) in block
    assert (
        "-f docker-compose.infra.yml -f docker-compose.go.yml -f docker-compose.yml"
        not in block
    )


def test_docker_context_excludes_frontend_generated_artifacts() -> None:
    expected = {
        "frontend/dist/",
        "frontend/coverage/",
        "frontend/test-results/",
        "frontend/playwright-report/",
        "frontend/.vitest/",
    }

    for relative_path in (".dockerignore",):
        patterns = {
            line.strip()
            for line in _read(relative_path).splitlines()
            if line.strip() and not line.lstrip().startswith("#")
        }
        assert expected <= patterns


def test_docker_context_excludes_temporal_bootstrap_credentials() -> None:
    patterns = {
        line.strip()
        for line in _read(".dockerignore").splitlines()
        if line.strip() and not line.lstrip().startswith("#")
    }

    assert {".temporal-bootstrap/", "**/.temporal-bootstrap/"} <= patterns


def test_go_service_builders_use_the_patched_repository_toolchain() -> None:
    expected = (
        "golang:1.27.5-alpine3.24@sha256:"
        "73ccbb50bd7aee45389a12248d61e76f144a841429551fd6208201b535b09868"
    )

    for relative_path in (
        "services/gateway/Dockerfile",
        "services/ws-hub/Dockerfile",
        "services/file-processor/Dockerfile",
    ):
        assert expected in _read(relative_path), relative_path


def test_file_processor_sum_is_complete_for_standalone_docker_build() -> None:
    go_sum = _read("services/file-processor/go.sum")

    for module, version in (
        ("github.com/klauspost/cpuid/v2", "v2.4.0"),
        ("github.com/pelletier/go-toml/v2", "v2.4.3"),
    ):
        assert f"{module} {version} h1:" in go_sum
        assert f"{module} {version}/go.mod h1:" in go_sum


def test_file_processor_builds_health_probe_with_patched_dependencies() -> None:
    dockerfile = _read("services/file-processor/Dockerfile")
    health_probe = dockerfile[
        dockerfile.index("AS health-probe") : dockerfile.index("# Runtime stage")
    ]

    assert "GRPC_HEALTH_PROBE_VERSION=v0.4.57" in health_probe
    for dependency in (
        "github.com/go-jose/go-jose/v4@v4.1.7",
        "github.com/spiffe/go-spiffe/v2@v2.9.0",
        "google.golang.org/grpc@v1.84.0",
        "golang.org/x/net@v0.64.0",
        "golang.org/x/text@v0.44.0",
    ):
        assert dependency in health_probe
    assert "go mod download" in health_probe
    assert "CGO_ENABLED=0 GOOS=linux go build" in health_probe
    assert "-X main.versionTag=${GRPC_HEALTH_PROBE_VERSION}" in health_probe
    assert "wget" not in health_probe


def test_migration_image_ships_every_first_party_package_alembic_imports() -> None:
    """`alembic upgrade head` runs from the backend runtime image.

    alembic/env.py once imported a helper from scripts/, which that image
    does not contain, so the migrations container crash-looped and the
    backend never started.
    """
    import ast

    env_tree = ast.parse(_read("alembic/env.py"))
    imported_roots = {
        (node.module or "").split(".")[0]
        for node in ast.walk(env_tree)
        if isinstance(node, ast.ImportFrom) and node.level == 0
    } | {
        alias.name.split(".")[0]
        for node in ast.walk(env_tree)
        if isinstance(node, ast.Import)
        for alias in node.names
    }
    first_party = {root for root in imported_roots if (ROOT / root).is_dir()}
    first_party.discard("alembic")  # the library, not the migrations directory

    dockerfile = _read("backend.Dockerfile")
    runtime = dockerfile[dockerfile.index("AS runtime") :]
    copied = set(re.findall(r"^COPY --chown=app:app (\S+) \./", runtime, re.MULTILINE))

    assert "scripts" not in first_party
    assert first_party <= copied, first_party - copied
    assert {"app", "alembic", "alembic.ini"} <= copied


def test_prometheus_target_expectation_matches_the_configured_jobs() -> None:
    script = _read("start-docker.ps1")
    wait = script[script.index("function Wait-PrometheusTargets") :]
    wait = wait[: wait.index("\nfunction ")]

    # Storage is always SeaweedFS, which has no MinIO metrics job: every job
    # the launcher waits for must exist in the scrape configuration, and the
    # storage topology no longer changes the expectation.
    expected = re.search(r"\$expectedJobs = @\(([^)]*)\)", wait)
    assert expected is not None
    expected_jobs = set(re.findall(r'"([^"]+)"', expected.group(1)))
    configured = {
        job["job_name"]
        for job in yaml.safe_load(_read("infrastructure/observability/prometheus.yml"))[
            "scrape_configs"
        ]
    }
    assert "minio" not in expected_jobs | configured
    assert expected_jobs <= configured
    assert "$expectedJobs +=" not in wait
    assert "SeaweedFSStorage" not in script
    assert "StorageIsSeaweedFS" not in script
    assert "MinIO Console" not in script
    assert "localhost:9001" not in script


@pytest.mark.parametrize(
    "relative_path", ("docker-compose.yml", "docker-compose.full.yml")
)
def test_migrations_disable_inherited_backend_runtime_healthcheck(
    relative_path: str,
) -> None:
    migrations = _compose(relative_path)["services"]["migrations"]
    dockerfile = _read("backend.Dockerfile")
    runtime = dockerfile[dockerfile.index("AS runtime") :]

    assert migrations["build"]["dockerfile"] == "backend.Dockerfile"
    assert migrations["build"]["target"] == "runtime"
    assert migrations["command"] == [
        "sh",
        "-c",
        "alembic upgrade head && python -m app.services.partition_manager",
    ]
    assert re.search(r"^HEALTHCHECK\b", runtime, re.MULTILINE)
    assert migrations.get("healthcheck") == {"disable": True}


def test_temporal_startup_diagnostic_is_scoped_to_full_start_failures() -> None:
    script = _read("start-docker.ps1")
    call = "Write-TemporalStartupDiagnostic -ComposeArgs $ComposeArgs -EnvFile $EnvFile"
    assert script.count(call) == 2
    bootstrap_start = script.index("# -- Start services")
    bootstrap_end = script.index(
        "    $bootstrapLease = Enter-TemporalBootstrapLease", bootstrap_start
    )
    bootstrap_branch = script[bootstrap_start:bootstrap_end]
    assert bootstrap_branch.index("if ($LASTEXITCODE -ne 0)") < bootstrap_branch.index(
        call
    )
    assert bootstrap_branch.index(call) < bootstrap_branch.index(
        "throw 'Temporal dependency startup failed"
    )
    start = script.index('    Write-Status "Starting containers..."')
    end = script.index("# -- Health check loop", start)
    branch = script[start:end]
    assert branch.index("if ($LASTEXITCODE -ne 0)") < branch.index(call)
    assert branch.index(call) < branch.index("exit 1")
    # A start without Temporal has no Temporal containers to diagnose.
    assert "if ($Temporal) { " + call + " }" in branch


def test_temporal_startup_diagnostic_suppresses_untrusted_output() -> None:
    pwsh = shutil.which("pwsh")
    assert pwsh is not None
    definitions = _powershell_function(
        _read("start-docker.ps1"),
        "Get-TemporalDiagnosticSummary",
        "Assert-LiveStandPrivatePath",
    )
    controls = r"""$ErrorActionPreference = "Stop"

$privateMarker = "PRIVATE-MARKER-DO-NOT-EMIT"
$summary = @(Get-TemporalDiagnosticSummary `
    -StateLine "restarting|false|2|false|4|starting|0" `
    -LogLines @("irrelevant $privateMarker", "password authentication failed $privateMarker", "yaml: line 4 $privateMarker") `
    -LogsAvailable $true)
if ($summary -notcontains "temporal_state=restarting|false|2|false|4|starting|0") { throw "state summary missing" }
if ($summary -notcontains "temporal_signature=database_auth") { throw "database category missing" }
if ($summary -notcontains "temporal_signature=render_or_config") { throw "config category missing" }
if (($summary -join "`n").Contains($privateMarker)) { throw "private log text leaked" }

$summary = @(Get-TemporalDiagnosticSummary -StateLine "running|true|0|false|0|healthy|0|$privateMarker" -LogLines @("$privateMarker") -LogsAvailable $true)
if ($summary -notcontains "temporal_state=unavailable") { throw "invalid state accepted" }
if ($summary -notcontains "temporal_logs=unrecognized") { throw "unrecognized log state missing" }
if (($summary -join "`n").Contains($privateMarker)) { throw "private state or log text leaked" }

$examples = [ordered]@{
    missing_input = "POSTGRES_PWD env var required"
    invalid_jwks_url = "TEMPORAL_JWKS_URL must use the https scheme"
    missing_trust_anchor = "JWKS trust anchor private-path was not provided"
    tls_trust = "x509: certificate signed by unknown authority"
    missing_utility = "getent: not found"
    render_or_config = "sed: unterminated replacement"
    database_auth = "password authentication failed"
    network = "connection refused"
    fatal_or_panic = "panic: failure"
}
foreach ($name in $examples.Keys) {
    $summary = @(Get-TemporalDiagnosticSummary -LogLines @("$($examples[$name]) $privateMarker") -LogsAvailable $true)
    if ($summary -notcontains "temporal_signature=$name") { throw "expected category missing" }
    if (($summary -join "`n").Contains($privateMarker)) { throw "private category source leaked" }
}

$summary = @(Get-TemporalDiagnosticSummary -LogsAvailable $false)
if ($summary -notcontains "temporal_logs=unavailable") { throw "unavailable logs not marked" }
$summary = @(Get-TemporalDiagnosticSummary -LogLines @() -LogsAvailable $true)
if ($summary -notcontains "temporal_logs=empty") { throw "empty logs not marked" }

function global:docker {
    $global:LASTEXITCODE = 0
    if ($args -contains "ps") { return ("a" * 64) }
    if ($args -contains "inspect") { return "exited|false|2|false|3|none|0" }
    if ($args -contains "logs") { return "yaml: line 4 $privateMarker" }
    $global:LASTEXITCODE = 1
}
$summary = @(Write-TemporalStartupDiagnostic -ComposeArgs @("-p", "owned-test") -EnvFile "synthetic")
if ($summary -notcontains "temporal_state=exited|false|2|false|3|none|0") { throw "inspect tuple missing" }
if ($summary -notcontains "temporal_signature=render_or_config") { throw "captured category missing" }
if (($summary -join "`n").Contains($privateMarker)) { throw "captured log text leaked" }

function global:docker { $global:LASTEXITCODE = 0; return "untrusted-$privateMarker" }
$summary = @(Write-TemporalStartupDiagnostic -ComposeArgs @("-p", "owned-test") -EnvFile "synthetic")
if ($summary -notcontains "temporal_diagnostic=container_unavailable") { throw "invalid container id accepted" }
if (($summary -join "`n").Contains($privateMarker)) { throw "invalid id leaked" }

function global:docker { throw "private-$privateMarker" }
$summary = @(Write-TemporalStartupDiagnostic -ComposeArgs @("-p", "owned-test") -EnvFile "synthetic")
if ($summary -notcontains "temporal_diagnostic=unavailable") { throw "docker failure not contained" }
if (($summary -join "`n").Contains($privateMarker)) { throw "exception text leaked" }

$scannerCategory = "temporal_worker_scanner_auth=denied"
$scannerLine = 'temporal-1 | {"level":"error","msg":"error starting workflow","error":"Request unauthorized.","logging-call-at":"service/worker/scanner/scanner.go:270","stacktrace":"PRIVATE-MARKER-DO-NOT-EMIT"}'
$fatalLine = 'temporal-1 | {"level":"fatal","msg":"error starting scanner","error":"Request unauthorized.","logging-call-at":"service/worker/service.go:314","stacktrace":"PRIVATE-MARKER-DO-NOT-EMIT"}'
$summary = @(Get-TemporalDiagnosticSummary -LogLines @($scannerLine, $fatalLine, $scannerLine) -LogsAvailable $true)
if (($summary -join ",") -cne "temporal_state=unavailable,temporal_signature=fatal_or_panic,$scannerCategory,temporal_fatal=scanner_start_auth_denied") { throw "scanner category or existing category order incorrect" }
if (($summary -join "`n").Contains($privateMarker)) { throw "scanner record leaked" }
$summary = @(Get-TemporalDiagnosticSummary -LogLines @($fatalLine) -LogsAvailable $true)
if (($summary -join ",") -cne "temporal_state=unavailable,temporal_signature=fatal_or_panic,temporal_fatal=scanner_start_auth_denied") { throw "fatal-only classification changed" }
$fatalCategory = "temporal_fatal=scanner_start_auth_denied"
$absoluteCaller = '/home/runner/work/temporal/temporal/service/worker/service.go:314'
$absoluteFatalLine = $fatalLine.Replace('service/worker/service.go:314', $absoluteCaller)
$summary = @(Get-TemporalDiagnosticSummary -LogLines @($absoluteFatalLine) -LogsAvailable $true)
if ($summary -notcontains $fatalCategory) { throw "official absolute fatal caller not classified" }
if (($summary -join "`n").Contains($privateMarker)) { throw "absolute fatal record leaked" }
foreach ($caller in @(
    ('prefix' + $absoluteCaller),
    ($absoluteCaller + 'suffix'),
    $absoluteCaller.Replace('/service/', '/../service/'),
    $absoluteCaller.Replace('/worker/', '/Worker/'),
    $absoluteCaller.Replace(':314', ':315'),
    $absoluteCaller.Replace('service.go', 'scanner.go'),
    '/different/build/service/worker/service.go:314',
    ($absoluteCaller + '\n'),
    ($absoluteCaller + '\r')
)) {
    $line = $fatalLine.Replace('service/worker/service.go:314', $caller)
    $summary = @(Get-TemporalDiagnosticSummary -LogLines @($line) -LogsAvailable $true)
    if ($summary -contains $fatalCategory) { throw "unrecognized fatal caller accepted" }
    if (($summary -join "`n").Contains($privateMarker)) { throw "caller negative record leaked" }
}
# The bound includes the Compose prefix and measures PowerShell UTF-16 units.
foreach ($length in @(16384, 16385)) {
    $line = $absoluteFatalLine.Replace($privateMarker, $privateMarker + ('x' * ($length - $absoluteFatalLine.Length)))
    if ($line.Length -ne $length) { throw "fatal length fixture incorrect" }
    $summary = @(Get-TemporalDiagnosticSummary -LogLines @($line) -LogsAvailable $true)
    if (($summary -contains $fatalCategory) -ne ($length -eq 16384)) { throw "fatal line length boundary incorrect" }
    if (($summary -join "`n").Contains($privateMarker)) { throw "bounded fatal record leaked" }
}
foreach ($position in @(50, 51)) {
    $lines = @('unrecognized PRIVATE-MARKER-DO-NOT-EMIT') * ($position - 1)
    $lines += $absoluteFatalLine
    $summary = @(Get-TemporalDiagnosticSummary -LogLines $lines -LogsAvailable $true)
    if (($summary -contains $fatalCategory) -ne ($position -eq 50)) { throw "fatal record count boundary incorrect" }
    if (($summary -join "`n").Contains($privateMarker)) { throw "bounded record sequence leaked" }
}

$fatalNegatives = @(
    $scannerLine,
    $fatalLine.Replace('"level":"fatal"', '"level":"error"'),
    $fatalLine.Replace('"msg":"error starting scanner"', '"msg":"different"'),
    $fatalLine.Replace('Request unauthorized.', 'Request unauthorized. extra'),
    $fatalLine.Replace('service.go:314', 'service.go:315'),
    $fatalLine.Replace('"error":', '"Error":'),
    $fatalLine.Replace('"error":"Request unauthorized."', '"error":null'),
    $fatalLine.Replace('"level":"fatal"', '"level":"error","level":"fatal"'),
    $fatalLine.Replace('"level":"fatal"', '"Level":"error","level":"fatal"'),
    ('{"nested":' + $fatalLine.Substring($fatalLine.IndexOf('{')) + '}'),
    $fatalLine.Substring(0, $fatalLine.Length - 1),
    $fatalLine.Replace('PRIVATE-MARKER-DO-NOT-EMIT', ('x' * 16384))
)
foreach ($line in $fatalNegatives) {
    $summary = @(Get-TemporalDiagnosticSummary -LogLines @($line) -LogsAvailable $true)
    if ($summary -contains $fatalCategory) { throw "untrusted fatal tuple accepted" }
    if (($summary -join "`n").Contains($privateMarker)) { throw "fatal private text leaked" }
}
$summary = @(Get-TemporalDiagnosticSummary -LogLines @($fatalLine, $fatalLine) -LogsAvailable $true)
if (@($summary | Where-Object { $_ -ceq $fatalCategory }).Count -ne 1) { throw "duplicate fatal categories emitted" }
$summary = @(Get-TemporalDiagnosticSummary -LogLines @($fatalLine) -LogsAvailable $false)
if ($summary -contains $fatalCategory) { throw "unavailable fatal logs classified" }

$reordered = 'temporal-1 | { "logging-call-at": "github.com/temporalio/temporal/service/worker/scanner/scanner.go:270", "error": "Request unauthorized." }'
$summary = @(Get-TemporalDiagnosticSummary -LogLines @($reordered) -LogsAvailable $true)
if ($summary -notcontains $scannerCategory) { throw "reordered scanner fields not classified" }

$negativeControls = @(
    [PSCustomObject]@{ name = "source only in stacktrace"; lines = @('{"error":"Request unauthorized.","logging-call-at":"service/worker/service.go:314","stacktrace":"service/worker/scanner/scanner.go:270 PRIVATE-MARKER-DO-NOT-EMIT"}') }
    [PSCustomObject]@{ name = "denial only in stacktrace"; lines = @('{"error":"different","logging-call-at":"service/worker/scanner/scanner.go:270","stacktrace":"Request unauthorized. PRIVATE-MARKER-DO-NOT-EMIT"}') }
    [PSCustomObject]@{ name = "different line"; lines = @('{"error":"Request unauthorized.","logging-call-at":"service/worker/scanner/scanner.go:2700"}') }
    [PSCustomObject]@{ name = "different denial"; lines = @('{"error":"Request unauthorized. extra","logging-call-at":"service/worker/scanner/scanner.go:270"}') }
    [PSCustomObject]@{ name = "split records"; lines = @('{"error":"different","logging-call-at":"service/worker/scanner/scanner.go:270"}', '{"error":"Request unauthorized.","logging-call-at":"service/worker/service.go:314"}') }
    [PSCustomObject]@{ name = "nested fields"; lines = @('{"nested":{"error":"Request unauthorized.","logging-call-at":"service/worker/scanner/scanner.go:270"}}') }
    [PSCustomObject]@{ name = "malformed"; lines = @('{"error":"Request unauthorized.","logging-call-at":"service/worker/scanner/scanner.go:270" PRIVATE-MARKER-DO-NOT-EMIT') }
)
foreach ($control in $negativeControls) {
    $summary = @(Get-TemporalDiagnosticSummary -LogLines $control.lines -LogsAvailable $true)
    if ($summary -contains $scannerCategory) { throw "scanner negative control matched: $($control.name)" }
    if (($summary -join "`n").Contains($privateMarker)) { throw "negative control leaked" }
}
$summary = @(Get-TemporalDiagnosticSummary -LogLines @($scannerLine) -LogsAvailable $false)
if ($summary -contains $scannerCategory) { throw "unavailable logs were classified" }

function global:docker {
    $global:LASTEXITCODE = 0
    if ($args -contains "ps") { return ("a" * 64) }
    if ($args -contains "inspect") { return "exited|false|2|false|3|none|0" }
    if ($args -contains "logs") { return $scannerLine }
    $global:LASTEXITCODE = 1
}
$summary = @(Write-TemporalStartupDiagnostic -ComposeArgs @("-p", "owned-test") -EnvFile "synthetic")
if ($summary -notcontains $scannerCategory) { throw "scanner category missing from bounded Docker diagnostic" }
if (($summary -join "`n").Contains($privateMarker)) { throw "Docker scanner record leaked" }
"synthetic diagnostic checks passed"
"""

    async def run() -> tuple[int | None, str, str]:
        process = await asyncio.create_subprocess_exec(
            pwsh,
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            definitions + "\n" + controls,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        try:
            stdout, stderr = await asyncio.wait_for(process.communicate(), timeout=20)
        except TimeoutError:
            process.kill()
            await process.wait()
            raise
        return process.returncode, stdout.decode("utf-8"), stderr.decode("utf-8")

    exit_code, stdout, stderr = asyncio.run(run())
    assert exit_code == 0, stderr
    assert stdout.strip() == "synthetic diagnostic checks passed"
    assert stderr == ""


@pytest.mark.parametrize(
    ("compose_name", "on_request"),
    [
        (
            "docker-compose.yml",
            {
                "temporal",
                "temporal-admin-tools",
                "temporal-jwks-ca",
                "temporal-namespace-init",
                "temporal-ui",
            },
        ),
        (
            "docker-compose.full.yml",
            {
                "file-processor",
                "temporal",
                "temporal-admin-tools",
                "temporal-jwks-ca",
                "temporal-namespace-init",
            },
        ),
        ("docker-compose.go.yml", {"file-processor"}),
    ],
)
def test_temporal_and_the_file_processor_start_only_on_request(
    compose_name: str, on_request: set[str]
) -> None:
    services = _compose(compose_name)["services"]
    profiled = {
        name
        for name, service in services.items()
        if service.get("profiles") == ["temporal"]
    }

    assert profiled == on_request
    # Nothing that starts by default may wait for a service that is not started.
    for name, service in services.items():
        if name not in profiled:
            assert not profiled.intersection(service.get("depends_on", ())), name
    assert (
        services["gateway"]["environment"]["FILE_PROCESSING_ENABLED"]
        == "${FILE_PROCESSING_ENABLED:-false}"
    )


def test_launcher_and_chart_start_the_file_processor_only_on_request() -> None:
    script = _read("start-docker.ps1")
    assert "if ($Temporal -or $Down -or $Logs) {" in script
    assert '$ComposeArgs += @("--profile", "temporal")' in script
    assert (
        '$env:FILE_PROCESSING_ENABLED = if ($Temporal) { "true" } else { "false" }'
        in script
    )
    # The helper wrappers read only .env.docker.
    assert (
        'Set-EnvEntry -Path $EnvFile -Key "FILE_PROCESSING_ENABLED" '
        "-Value $env:FILE_PROCESSING_ENABLED"
    ) in script
    assert 'foreach ($name in @("temporal", "fileprocessor")) {' in script

    chart = "charts/university-ecosystem"
    values = yaml.safe_load(_read(f"{chart}/values.yaml"))
    assert values["fileProcessor"]["enabled"] is False
    assert "value: {{ .Values.fileProcessor.enabled | quote }}" in _read(
        f"{chart}/templates/gateway-deployment.yaml"
    )


def test_core_mode_optional_stop_selects_temporal_profile() -> None:
    script = _read("start-docker.ps1")
    optional_match = re.search(
        r"\$CoreOptionalComposeServices = \[string\[\]\]@\((.*?)\)",
        script,
        re.DOTALL,
    )
    assert optional_match is not None
    optional_services = re.findall(r'"([^"]+)"', optional_match.group(1))
    assert optional_services

    compose_services = _compose("docker-compose.full.yml")["services"]
    optional_profiles = {
        profile
        for name in optional_services
        for profile in compose_services[name].get("profiles", ())
    }
    assert "temporal" in optional_profiles

    core_stop_match = re.search(
        r"elseif \(\$Core\) \{[^{}]*?"
        r"(docker compose [^\r\n]*stop @CoreOptionalComposeServices)",
        script,
    )
    assert core_stop_match is not None
    stop_line = core_stop_match.group(1)
    assert "--profile temporal" in stop_line
    assert stop_line.index("--profile temporal") < stop_line.index("--env-file")
    assert "if ($Temporal -or $Down -or $Logs) {" in script


def test_launcher_down_resets_file_processing_enabled_after_compose_succeeds() -> None:
    script = _read("start-docker.ps1")
    section_start = script.index("# -- Handle -Down")
    block_start = script.index("if ($Down) {", section_start)
    block_end = script.index("# -- Handle -Logs", block_start)
    down_block = script[block_start:block_end]

    failure_start = down_block.index("if ($composeExitCode -ne 0) {")
    failure_end = down_block.index("}", failure_start)
    assert "exit $composeExitCode" in down_block[failure_start:failure_end]
    after_failure = down_block[failure_end + 1 :]

    named_entry_match = re.search(
        r'if\s*\(\s*Get-EnvEntry\b[^)]*"FILE_PROCESSING_ENABLED"\s*\)\s*\{([^{}]*)\}',
        after_failure,
        re.DOTALL,
    )
    assert named_entry_match is not None
    assert (
        'Set-EnvEntry -Path $EnvFile -Key "FILE_PROCESSING_ENABLED" -Value "false"'
        in named_entry_match.group(1)
    )
