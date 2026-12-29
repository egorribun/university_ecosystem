#!/usr/bin/env sh
# scripts/dc.sh — Docker Compose wrapper that always resolves to the git repo
# root regardless of caller cwd.
#
# `docker compose -f docker-compose.full.yml ...` is path-sensitive. Bash cwd
# drift from `cd subdir && ...` chains causes silent failure (compose exits 0
# with no rebuild because the compose file is looked up relative to the
# drifted cwd, e.g. `frontend/`). This wrapper ALWAYS resolves to the git repo
# root via `git rev-parse --show-toplevel` so cwd cannot drift the invocation.
#
# Usage examples:
#   bash scripts/dc.sh up -d --build frontend
#   bash scripts/dc.sh ps
#   bash scripts/dc.sh logs -f backend
#   bash scripts/dc.sh exec frontend sh -c 'ls -la /app/dist/client/assets'
#
# Compose topology overrides and destructive volume removal are deliberately
# unavailable here; use start-docker.ps1 (-ExtraCompose) for other topologies.
# Storage-starting commands share the launcher's legacy MinIO volume guard
# (ADR-042, docs/runbooks/s3-seaweedfs-cutover.md).
#
# Note: the `docker compose` exit code is not a reliable success signal when
# cwd drift causes silent failure.

set -e

ROOT="$(git rev-parse --show-toplevel 2>/dev/null)"
if [ -z "$ROOT" ]; then
  echo "scripts/dc.sh: ERROR — not in a git repository. Aborting." >&2
  exit 1
fi

cd "$ROOT"
ENV_FILE="$ROOT/.env.docker"
if [ ! -f "$ENV_FILE" ]; then
  echo "scripts/dc.sh: ERROR — .env.docker is missing. Run ./start-docker.ps1 once to generate it." >&2
  exit 1
fi

# Never let an `up` (including one scoped to another service) create empty
# SeaweedFS storage next to an unmigrated legacy MinIO volume. Keep read-only
# inspection and shutdown commands available for recovery.
guard_required=1
compose_command=
compose_command_index=0
expect_project=0
probe_project_set=0
probe_project=
argument_index=0
for argument; do
  argument_index=$((argument_index + 1))
  case "$argument" in
    -f*|-p?*|--file|--file=*|--project-directory|--project-directory=*|--env-file|--env-file=*)
      echo "scripts/dc.sh: Compose topology overrides are not supported; use start-docker.ps1 -ExtraCompose." >&2
      exit 2 ;;
  esac
  if [ "$expect_project" -eq 1 ]; then
    probe_project_set=1
    probe_project=$argument
    expect_project=0
    continue
  fi
  case "$argument" in
    -p|--project-name) expect_project=1 ;;
    --project-name=*) probe_project_set=1; probe_project=${argument#*=} ;;
    -*)
      echo "scripts/dc.sh: Unsupported global Compose option; refusing an unreviewed command shape." >&2
      exit 2 ;;
    *) compose_command=$argument; compose_command_index=$argument_index; break ;;
  esac
done
exec_payload_start=0
if [ "$compose_command" = exec ]; then
  service_position=$((compose_command_index + 1))
  program_position=$((compose_command_index + 2))
  argument_index=0
  exec_service=
  exec_program=
  for argument; do
    argument_index=$((argument_index + 1))
    [ "$argument_index" -eq "$service_position" ] && exec_service=$argument
    [ "$argument_index" -eq "$program_position" ] && exec_program=$argument
  done
  if [ -n "$exec_service" ] && [ -n "$exec_program" ]; then
    case "$exec_service:$exec_program" in
      -*|*:-*) ;;
      *) exec_payload_start=$((compose_command_index + 3)) ;;
    esac
  fi
fi
argument_index=0
for argument; do
  argument_index=$((argument_index + 1))
  if [ "$exec_payload_start" -gt 0 ] && [ "$argument_index" -ge "$exec_payload_start" ]; then
    break
  fi
  case "$argument" in
    --file|--file=*|--project-directory|--project-directory=*|--env-file|--env-file=*)
      echo "scripts/dc.sh: Compose topology overrides are not supported; use start-docker.ps1 -ExtraCompose." >&2
      exit 2 ;;
    -f*)
      case "$compose_command" in
        logs|exec) ;;
        *)
          echo "scripts/dc.sh: Compose topology overrides are not supported; use start-docker.ps1 -ExtraCompose." >&2
          exit 2 ;;
      esac ;;
  esac
done
case "$compose_command" in
  ps|logs|config|stop|images|top|ls|version|events|port) guard_required=0 ;;
  down)
    guard_required=0
    for argument; do
      case "$argument" in
        -v|-v=*|--volume|--volume=*|--volumes|--volumes=*)
          echo "scripts/dc.sh: Refusing destructive Compose down --volumes; use a separately reviewed data cleanup procedure." >&2
          exit 2 ;;
      esac
    done
    ;;
esac
if [ "$guard_required" -eq 1 ]; then
    # Same rule as start-docker.ps1 Assert-LegacyS3VolumeGuard.
    project=${COMPOSE_PROJECT_NAME:-}
    carriage_return=$(printf '\r')
    if [ -z "$project" ]; then
      while IFS='=' read -r key value || [ -n "$key" ]; do
        if [ "$key" = COMPOSE_PROJECT_NAME ]; then
          # Tolerate a CRLF env file written on Windows.
          project=${value%"$carriage_return"}
        fi
      done < "$ENV_FILE"
      # Compose accepts quoted env-file values; remove one matching pair.
      case "$project" in
        \"*\") project=${project#\"}; project=${project%\"} ;;
        \'*\') project=${project#\'}; project=${project%\'} ;;
      esac
    fi
    if [ -z "$project" ]; then
      project=university_ecosystem
    fi
    previous=
    argument_index=0
    for argument; do
      argument_index=$((argument_index + 1))
      if [ "$compose_command_index" -gt 0 ] && [ "$argument_index" -ge "$compose_command_index" ]; then
        break
      fi
      case "$previous" in
        -p|--project-name) project=$argument; previous=""; continue ;;
      esac
      case "$argument" in
        -p|--project-name) previous=$argument ;;
        --project-name=*) project=${argument#*=} ;;
      esac
    done
    # Docker's name filter matches substrings; compare every name exactly.
    if ! volumes=$(docker volume ls --format '{{.Name}}' 2>/dev/null); then
      echo "scripts/dc.sh: Cannot inspect Docker volumes; refusing to start storage without checking for a legacy MinIO volume." >&2
      exit 2
    fi
    has_volume() {
      printf '%s\n' "$volumes" | grep -Fxq -- "$1"
    }
    legacy=
    legacy_sources=
    for name in "${project}_minio-data" "${project}_minio_data"; do
      if has_volume "$name"; then
        legacy="$legacy $name"
        [ -z "$legacy_sources" ] || legacy_sources="$legacy_sources,"
        legacy_sources="$legacy_sources$name"
      fi
    done
    target_volume="${project}_seaweedfs_data"
    if [ -n "$legacy" ]; then
      attestation_file="$ROOT/.secrets/s3-cutover-attestation.txt"
      expected_attestation=$(printf 'schema_version=1\nproject_name=%s\nlegacy_source_volumes=%s\ntarget_volume=%s\nverified=VERIFIED_S3_CUTOVER' \
        "$project" "$legacy_sources" "$target_volume")
      actual_attestation=
      if [ -f "$attestation_file" ]; then
        actual_attestation=$(tr -d '\r' < "$attestation_file") || actual_attestation=
      fi
      if ! has_volume "$target_volume" || [ "$actual_attestation" != "$expected_attestation" ]; then
        echo "scripts/dc.sh: Legacy MinIO volume${legacy} requires existing target '$target_volume' and exact verified attestation .secrets/s3-cutover-attestation.txt. Follow docs/runbooks/s3-seaweedfs-cutover.md first." >&2
        exit 2
      fi
    fi
fi

is_dry_run=0
if [ "$compose_command" = down ]; then
  argument_index=0
  for argument; do
    argument_index=$((argument_index + 1))
    if [ "$argument_index" -gt "$compose_command_index" ] && [ "$argument" = "--dry-run" ]; then
      is_dry_run=1
      break
    fi
  done
fi
# Temporal and the file processor carry the "temporal" profile; without it these
# commands would leave containers started with -Temporal untouched.
case "$compose_command" in
  down|stop|ps|logs|images|top|events|port|kill|rm) set -- --profile temporal "$@" ;;
esac
docker compose -f docker-compose.full.yml --env-file "$ENV_FILE" "$@"
if [ "$compose_command" = down ] && [ "$is_dry_run" -eq 0 ] && grep -Eq '^[[:space:]]*FILE_PROCESSING_ENABLED[[:space:]]*=' "$ENV_FILE"; then
  needs_fp_reset=0
  check_status=0
  awk -v BINMODE=3 '{
    sub(/\r$/, "")
    if ($0 ~ /^[[:space:]]*FILE_PROCESSING_ENABLED[[:space:]]*=/ && $0 != "FILE_PROCESSING_ENABLED=false") {
      found = 1
    }
  }
  END {
    exit (found ? 0 : 10)
  }' "$ENV_FILE" || check_status=$?
  if [ "$check_status" -eq 0 ]; then
    needs_fp_reset=1
  elif [ "$check_status" -ne 10 ]; then
    exit "$check_status"
  fi
  if [ "$needs_fp_reset" -eq 1 ]; then
    if [ "$probe_project_set" -eq 1 ]; then
      set -- -p "$probe_project" --profile temporal ps -q file-processor
    else
      set -- --profile temporal ps -q file-processor
    fi
    if fp_running=$(docker compose -f docker-compose.full.yml --env-file "$ENV_FILE" "$@" 2>/dev/null); then
      fp_running=$(printf '%s' "$fp_running" | tr -d '[:space:]')
      if [ -z "$fp_running" ]; then
        tmp_env=$(mktemp "$ROOT/.env.docker.tmp.XXXXXX")
        trap 'rm -f "$tmp_env"' EXIT
        awk_status=0
        awk -v BINMODE=3 '{
          cr = sub(/\r$/, "") ? "\r" : ""
          if ($0 ~ /^[[:space:]]*FILE_PROCESSING_ENABLED[[:space:]]*=/ && $0 != "FILE_PROCESSING_ENABLED=false") {
            changed = 1
            print "FILE_PROCESSING_ENABLED=false" cr
          } else {
            print $0 cr
          }
        }
        END {
          exit (changed ? 0 : 10)
        }' "$ENV_FILE" > "$tmp_env" || awk_status=$?
        if [ "$awk_status" -eq 0 ]; then
          cat "$tmp_env" > "$ENV_FILE"
        elif [ "$awk_status" -ne 10 ]; then
          exit "$awk_status"
        fi
        rm -f "$tmp_env"
        trap - EXIT
      fi
    fi
  fi
fi
