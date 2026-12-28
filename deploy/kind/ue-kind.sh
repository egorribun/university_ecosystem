#!/usr/bin/env bash
# Bring up, check and tear down the v1.1 application deployment in a local kind
# cluster behind Envoy Gateway. Run end to end once, on 2026-12-20; the findings are
# in docs/runbooks/kind-envoy-deployment.md and
# docs/adr/ADR-060-envoy-gateway-kind-deployment.md.
#
# Safety model
#   * The script owns exactly one cluster, named in CLUSTER_NAME. It never reads
#     or writes ~/.kube/config and never uses the current kubectl context: every
#     cluster call goes through kc/hm, which pass an explicit kubeconfig file in
#     the state directory and the context of that cluster.
#   * `up` refuses to touch a cluster of that name unless a local owner record and
#     the owner ConfigMap inside the cluster carry the same run id.
#   * `drill` runs assert_owned first and notes the deployed Helm revision. It
#     deletes one `backend` pod and one `ws-hub` pod via `kc`, verifies recovery
#     through the edge, upgrades the frontend to an unpullable image, proves that
#     the pull is what failed and that the old pods still serve, and rolls back to
#     the noted revision, also when it fails or is interrupted on the way.
#   * `down` runs assert_owned first and then deletes that cluster by name. It
#     deletes nothing else and runs no `kubectl delete`.
#   * Secrets are generated at bring-up into a private temporary directory, are
#     loaded with --from-file, never appear in arguments or in output, and the
#     directory is removed on exit.
#
# Usage: ue-kind.sh {preflight|render|up|status|verify|drill|cert-export|create-admin|down}
#   up needs UE_KIND_BACKEND_DIGEST, UE_KIND_FRONTEND_DIGEST, UE_KIND_GATEWAY_DIGEST,
#   UE_KIND_WS_HUB_DIGEST and UE_KIND_FILE_PROCESSOR_DIGEST: the sha256:<64 hex>
#   digests of the published images of the release under test.
set -euo pipefail
umask 077

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
readonly SCRIPT_DIR
ROOT_DIR="$(cd -- "${SCRIPT_DIR}/../.." && pwd)"
readonly ROOT_DIR

# pins.env is data, not code: read KEY=VALUE lines instead of sourcing it.
load_pins() {
  local line key
  while IFS= read -r line || [[ -n "$line" ]]; do
    [[ -z "$line" || "$line" == \#* ]] && continue
    key="${line%%=*}"
    [[ "$key" =~ ^[A-Z][A-Z0-9_]*$ && "$line" == *=* ]] || { printf 'ue-kind: malformed pins.env line\n' >&2; exit 1; }
    printf -v "$key" '%s' "${line#*=}"
  done < "${SCRIPT_DIR}/pins.env"
}
load_pins

readonly CLUSTER_NAME="ue-v11-kind"
readonly CONTEXT="kind-${CLUSTER_NAME}"
readonly NAMESPACE="university-ecosystem"
readonly RELEASE="ue"
readonly STORE_RELEASE="ue-revocation-store"
readonly PUBLIC_HOST="ue.localhost"
readonly HTTPS_PORT="8443"
readonly HTTP_PORT="8080"
readonly ENVOY_IPPOOL_CIDR="192.168.128.0/24"
readonly GATEWAY_IPPOOL_CIDR="192.168.129.0/24"
readonly DRILL_UNPULLABLE_DIGEST="sha256:0000000000000000000000000000000000000000000000000000000000000000"
readonly CHART="${ROOT_DIR}/charts/university-ecosystem"
readonly STORE_CHART="${ROOT_DIR}/charts/revocation-store"
readonly IMAGE_REPOSITORY_PREFIX="ghcr.io/egorribun/university_ecosystem"

STATE_DIR="${UE_KIND_STATE_DIR:-${XDG_STATE_HOME:-${HOME}/.local/state}/ue-kind}"
readonly STATE_DIR
readonly KUBECONFIG_FILE="${STATE_DIR}/kubeconfig"
readonly OWNER_FILE="${STATE_DIR}/owner.env"
readonly OWNER_CONFIGMAP="ue-kind-owner"
WORK_DIR=""
# The revision to return to while a drill release may need undoing.
DRILL_ROLLBACK_REV=""

log() { printf '%s\n' "$*" >&2; }
die() { log "ue-kind: $*"; exit 1; }

cleanup() {
  local status=$?
  trap - EXIT
  if [[ -n "$DRILL_ROLLBACK_REV" ]]; then
    # A second Ctrl-C must not stop the rollback half way.
    trap '' INT TERM
    drill_rollback || { log "ue-kind: ROLLBACK FAILED; run '$0 drill' again or roll back by hand"; status=1; }
  fi
  if [[ -n "$WORK_DIR" && -d "$WORK_DIR" ]]; then
    rm -rf -- "$WORK_DIR"
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# Every cluster call carries the kubeconfig file and context of the owned cluster.
kc() { kubectl --kubeconfig "$KUBECONFIG_FILE" --context "$CONTEXT" "$@"; }
hm() { helm --kubeconfig "$KUBECONFIG_FILE" --kube-context "$CONTEXT" "$@"; }

need() { command -v "$1" >/dev/null 2>&1 || die "$1 is required but was not found on PATH"; }

preflight() {
  need docker
  need kind
  need kubectl
  need helm
  need openssl
  need curl
  need sha256sum
  docker info >/dev/null 2>&1 || die "the Docker daemon is not reachable"
  [[ "$(kind version)" == *"${KIND_VERSION}"* ]] || die "kind ${KIND_VERSION} is required (see pins.env)"
  [[ "$(helm version --template '{{.Version}}')" == "${HELM_VERSION}" ]] || die "helm ${HELM_VERSION} is required (see pins.env)"
  [[ "$(kubectl version --client -o json)" == *"\"gitVersion\": \"${KUBECTL_VERSION}\""* ]] || die "kubectl ${KUBECTL_VERSION} is required (see pins.env)"
  log "ue-kind: tools match pins.env"
}

require_digests() {
  local name var
  for name in BACKEND FRONTEND GATEWAY WS_HUB FILE_PROCESSOR; do
    var="UE_KIND_${name}_DIGEST"
    [[ "${!var:-}" =~ ^sha256:[0-9a-f]{64}$ ]] || die "${var} must be a sha256:<64 hex> image digest"
  done
}

# Arguments shared by render and up: image digests and the pieces the overlay
# cannot hold (the backend digest is also the Redis exporter's init image).
app_chart_args() {
  local tenant_id="$1"
  printf '%s\n' \
    --values "${SCRIPT_DIR}/values-kind.yaml" \
    --set-string "applicationSecrets.existingSecret=university-application" \
    --set-string "backend.image.digest=${UE_KIND_BACKEND_DIGEST}" \
    --set-string "outboxWorker.image.digest=${UE_KIND_BACKEND_DIGEST}" \
    --set-string "frontend.image.digest=${UE_KIND_FRONTEND_DIGEST}" \
    --set-string "gateway.image.digest=${UE_KIND_GATEWAY_DIGEST}" \
    --set-string "wsHub.image.digest=${UE_KIND_WS_HUB_DIGEST}" \
    --set-string "fileProcessor.image.digest=${UE_KIND_FILE_PROCESSOR_DIGEST}" \
    --set-string "redis.image.digest=${REDIS_IMAGE_DIGEST}" \
    --set-string "redis.metrics.image.digest=${REDIS_METRICS_IMAGE_DIGEST}" \
    --set-string "nats.image.digest=${NATS_IMAGE_DIGEST}" \
    --set-string "nats.container.image.digest=${NATS_IMAGE_DIGEST}" \
    --set-string "redis.metrics.passwordFileInitImage.repository=${IMAGE_REPOSITORY_PREFIX}/backend" \
    --set-string "redis.metrics.passwordFileInitImage.tag=" \
    --set-string "redis.metrics.passwordFileInitImage.digest=${UE_KIND_BACKEND_DIGEST}" \
    --set-string "backend.config.mvpTenantId=${tenant_id}"
  # backend.config.mvpTenantId renders MVP_TENANT_ID for the backend and the outbox
  # worker (ADR-053); the chart ignores that name in its generic env maps.
}

store_chart_args() {
  printf '%s\n' \
    --set-string "applicationReleaseName=${RELEASE}" \
    --set-string "redis.fullnameOverride=${RELEASE}-revocation-redis" \
    --set-string "redis.commonLabels.university-ecosystem\\.io/revocation-store-for=${RELEASE}" \
    --set-string "redis.commonLabels.app\\.kubernetes\\.io/instance=${RELEASE}" \
    --set-string "redis.auth.existingSecret=revocation-redis-credentials" \
    --set-string "redis.auth.existingSecretPasswordKey=revocation-redis-password" \
    --set-string "redis.image.digest=${REDIS_IMAGE_DIGEST}" \
    --set-string "redis.metrics.image.digest=${REDIS_METRICS_IMAGE_DIGEST}" \
    --set-string "global.backendImageRepository=${IMAGE_REPOSITORY_PREFIX}/backend" \
    --set-string "global.backendImageDigest=${UE_KIND_BACKEND_DIGEST}" \
    --set-string "redis.metrics.passwordFileInitImage.repository=${IMAGE_REPOSITORY_PREFIX}/backend" \
    --set-string "redis.metrics.passwordFileInitImage.digest=${UE_KIND_BACKEND_DIGEST}"
}

cmd_render() {
  require_digests
  local tenant_id="00000000-0000-4000-8000-000000000000"
  local -a args=()
  mapfile -t args < <(app_chart_args "$tenant_id")
  helm template "$RELEASE" "$CHART" --dependency-update=false --namespace "$NAMESPACE" "${args[@]}"
}

# --- ownership ------------------------------------------------------------

owner_value() { sed -n "s/^$1=//p" "$OWNER_FILE" | head -n 1; }

# The list is captured first: under pipefail, `grep -q` closing the pipe early would
# turn a match into a failure through SIGPIPE.
cluster_exists() {
  local clusters
  clusters="$(kind get clusters 2>/dev/null)" || return 1
  grep -Fxq -- "$CLUSTER_NAME" <<<"$clusters"
}

node_container_id() {
  docker inspect --format '{{.Id}}' "${CLUSTER_NAME}-control-plane" 2>/dev/null
}

# Refuse to continue unless this machine's record and the cluster agree that this
# script created it. When the API server is down, the recorded node container id
# must still match the container that carries the cluster name.
assert_owned() {
  [[ -f "$OWNER_FILE" ]] || die "no owner record at ${OWNER_FILE}; refusing to touch a cluster named ${CLUSTER_NAME}"
  [[ "$(owner_value CLUSTER_NAME)" == "$CLUSTER_NAME" ]] || die "owner record names another cluster"
  cluster_exists || die "kind has no cluster named ${CLUSTER_NAME}"
  local run_id recorded_node
  run_id="$(owner_value RUN_ID)"
  recorded_node="$(owner_value NODE_CONTAINER_ID)"
  [[ "$run_id" =~ ^[0-9a-f]{12}$ ]] || die "owner record has no valid run id"
  [[ -f "$KUBECONFIG_FILE" ]] || die "kubeconfig ${KUBECONFIG_FILE} is missing"
  local actual
  if actual="$(kc -n kube-system get configmap "$OWNER_CONFIGMAP" -o 'jsonpath={.data.run-id}' 2>/dev/null)"; then
    [[ "$actual" == "$run_id" ]] || die "owner ConfigMap carries a different run id"
  else
    [[ -n "$recorded_node" && "$(node_container_id)" == "$recorded_node" ]] \
      || die "the API server is unreachable and the node container is not the recorded one"
  fi
}

# --- secrets --------------------------------------------------------------

rand_hex() { openssl rand -hex "$1"; }
rand_b64url() { openssl rand -base64 32 | tr '+/' '-_' | tr -d '=\n'; }
rand_fernet() { openssl rand -base64 32 | tr '+/' '-_' | tr -d '\n'; }

secret_exists() { kc -n "$NAMESPACE" get secret "$1" >/dev/null 2>&1; }

# Write each value to its own file under $1 so that nothing secret is passed as an
# argument. Values are generated here and exist only in the cluster afterwards.
generate_secret_files() {
  local dir="$1"
  mkdir -p "${dir}/postgres" "${dir}/connections" "${dir}/application" "${dir}/redis" "${dir}/revocation" "${dir}/object" "${dir}/spicedb"
  local pg_admin migrator app worker spicedb temporal redis_pw revocation_pw
  pg_admin="$(rand_hex 24)"; migrator="$(rand_hex 24)"; app="$(rand_hex 24)"
  worker="$(rand_hex 24)"; spicedb="$(rand_hex 24)"; temporal="$(rand_hex 24)"
  redis_pw="$(rand_hex 24)"; revocation_pw="$(rand_hex 24)"
  printf '%s' "$pg_admin" > "${dir}/postgres/postgres-password"
  printf '%s' "$migrator" > "${dir}/postgres/ue-migrator-password"
  printf '%s' "$app" > "${dir}/postgres/ue-app-password"
  printf '%s' "$worker" > "${dir}/postgres/ue-worker-password"
  printf '%s' "$spicedb" > "${dir}/postgres/ue-spicedb-password"
  printf '%s' "$temporal" > "${dir}/postgres/ue-temporal-password"
  printf '%s' "$redis_pw" > "${dir}/redis/redis-password"
  printf '%s' "$revocation_pw" > "${dir}/revocation/revocation-redis-password"
  printf '%s' "postgresql+asyncpg://ue_app:${app}@postgres:5432/university" > "${dir}/connections/database-url"
  printf '%s' "postgresql+asyncpg://ue_migrator:${migrator}@postgres:5432/university" > "${dir}/connections/migration-database-url"
  printf '%s' "postgresql+asyncpg://ue_worker:${worker}@postgres:5432/university" > "${dir}/connections/notifications-database-url"
  printf '%s' "redis://:${redis_pw}@${RELEASE}-redis-master:6379/0" > "${dir}/connections/redis-backend-url"
  printf '%s' "redis://:${redis_pw}@${RELEASE}-redis-master:6379/3" > "${dir}/connections/redis-gateway-url"
  printf '%s' "redis://:${redis_pw}@${RELEASE}-redis-master:6379/1" > "${dir}/connections/rate-limit-storage-uri"
  printf '%s' "redis://:${revocation_pw}@${RELEASE}-revocation-redis-master:6379/0" > "${dir}/connections/redis-revocation-url"
  printf '%s' "nats://${RELEASE}-nats:4222" > "${dir}/connections/nats-url"
  rand_hex 24 > "${dir}/connections/nats-auth-token"
  # The application Secret: the key list equals the chart's deployment contract
  # (templates/deployment-contract.yaml) and is checked against it by the tests.
  openssl genrsa -out "${dir}/application/jwt-rsa-private-key" 2048 2>/dev/null
  openssl rsa -in "${dir}/application/jwt-rsa-private-key" -pubout -out "${dir}/application/jwt-rsa-public-key" 2>/dev/null
  local key
  for key in jwt-secret internal-hmac-secret ws-hub-internal-secret csrf-hmac-secret \
             spicedb-preshared-key audit-log-secret token-hmac-secret idempotency-hmac-secret \
             temporal-api-key; do
    rand_hex 32 > "${dir}/application/${key}"
  done
  # The chart mounts this key as ELASTICSEARCH_PASSWORD_FILE and the application
  # refuses an empty file, even though Elasticsearch is not deployed here.
  rand_hex 16 > "${dir}/application/elasticsearch-password"
  printf '%s' "kind-totp-1:$(rand_fernet)" > "${dir}/application/mfa-totp-encryption-keys"
  printf '%s' "kind-otp-1:$(rand_b64url)" > "${dir}/application/mfa-email-otp-hmac-keys"
  printf '%s' "kind-otp-1" > "${dir}/application/mfa-email-otp-active-hmac-key-id"
  printf '%s' "kind-kek-1:$(rand_b64url)" > "${dir}/application/mfa-email-delivery-keks"
  printf '%s' "kind-kek-1" > "${dir}/application/mfa-email-delivery-active-kek-id"
  printf '%s' "kind-trusted-1:$(rand_b64url)" > "${dir}/application/mfa-trusted-device-hmac-keys"
  printf '%s' "kind-trusted-1" > "${dir}/application/mfa-trusted-device-active-hmac-key-id"
  rand_hex 10 > "${dir}/application/minio-access-key"
  rand_hex 20 > "${dir}/application/minio-secret-key"
  # None of the dependency pods reads a credential from its environment. SeaweedFS
  # takes its S3 identity from a file (-s3.config). SpiceDB reads ./spicedb.env at
  # start-up and PGPASSFILE through pgx, so its key and database password are files.
  printf '{"identities":[{"name":"ue-kind","credentials":[{"accessKey":"%s","secretKey":"%s"}],"actions":["Admin","Read","Write"]}]}\n' \
    "$(< "${dir}/application/minio-access-key")" "$(< "${dir}/application/minio-secret-key")" > "${dir}/object/s3.json"
  printf 'SPICEDB_GRPC_PRESHARED_KEY=%s\n' "$(< "${dir}/application/spicedb-preshared-key")" > "${dir}/spicedb/spicedb.env"
  printf 'postgres:5432:spicedb:ue_spicedb:%s\n' "$spicedb" > "${dir}/spicedb/pgpass"
}

create_secret() {
  local name="$1" dir="$2"
  local -a from=()
  local file
  for file in "$dir"/*; do
    from+=(--from-file "$(basename "$file")=${file}")
  done
  kc -n "$NAMESPACE" create secret generic "$name" "${from[@]}"
}

ensure_secrets() {
  local present=0 name
  for name in ue-postgres-credentials university-connections university-application \
              redis-credentials revocation-redis-credentials ue-object-store ue-spicedb-config; do
    if secret_exists "$name"; then present=$((present + 1)); fi
  done
  if [[ "$present" -eq 7 ]]; then
    log "ue-kind: secrets already present"
    return 0
  fi
  # A partial set would mix new passwords with old ones; never repair it silently.
  [[ "$present" -eq 0 ]] || die "only ${present} of 7 generated Secrets exist; delete the cluster with '$0 down' and start again"
  WORK_DIR="$(mktemp -d "${STATE_DIR}/secrets.XXXXXX")"
  generate_secret_files "$WORK_DIR"
  create_secret ue-postgres-credentials "${WORK_DIR}/postgres"
  create_secret university-connections "${WORK_DIR}/connections"
  create_secret university-application "${WORK_DIR}/application"
  create_secret redis-credentials "${WORK_DIR}/redis"
  create_secret revocation-redis-credentials "${WORK_DIR}/revocation"
  create_secret ue-object-store "${WORK_DIR}/object"
  create_secret ue-spicedb-config "${WORK_DIR}/spicedb"
  rm -rf -- "$WORK_DIR"
  WORK_DIR=""
}

# --- cluster and platform -------------------------------------------------

write_owner_record() {
  local run_id="$1"
  {
    printf 'CLUSTER_NAME=%s\n' "$CLUSTER_NAME"
    printf 'RUN_ID=%s\n' "$run_id"
    printf 'NODE_CONTAINER_ID=%s\n' "$(node_container_id)"
    printf 'TENANT_ID=%s\n' "$(new_tenant_id)"
    printf 'CREATED_AT=%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  } > "$OWNER_FILE"
}

new_tenant_id() {
  local hex
  hex="$(openssl rand -hex 16)"
  printf '%s-%s-4%s-a%s-%s' "${hex:0:8}" "${hex:8:4}" "${hex:13:3}" "${hex:17:3}" "${hex:20:12}"
}

# A TCP connection that succeeds means something already listens on the port. A
# closed port refuses it, at once on Linux and after about two seconds on Windows,
# where curl would report a timeout (28) instead of "connection refused" (7).
port_in_use() {
  { : > "/dev/tcp/127.0.0.1/$1"; } 2>/dev/null
}

create_cluster() {
  mkdir -p "$STATE_DIR"
  chmod 700 "$STATE_DIR"
  if cluster_exists; then
    [[ -f "$OWNER_FILE" ]] || die "a kind cluster named ${CLUSTER_NAME} already exists and this script did not create it"
    assert_owned
    log "ue-kind: resuming the cluster this script created"
    return 0
  fi
  [[ ! -f "$OWNER_FILE" ]] || die "stale owner record ${OWNER_FILE} without a cluster; remove it deliberately and run again"
  for port in "$HTTPS_PORT" "$HTTP_PORT"; do
    if port_in_use "$port"; then
      die "host port ${port} is already in use"
    fi
  done
  local run_id
  run_id="$(rand_hex 6)"
  kind create cluster --name "$CLUSTER_NAME" --image "$KIND_NODE_IMAGE" \
    --config "${SCRIPT_DIR}/cluster.yaml" --kubeconfig "$KUBECONFIG_FILE" --wait 0s
  write_owner_record "$run_id"
  kc -n kube-system create configmap "$OWNER_CONFIGMAP" --from-literal "run-id=${run_id}" \
    --from-literal "cluster=${CLUSTER_NAME}"
}

fetch_calico() {
  local file="${STATE_DIR}/calico.yaml"
  curl --fail --silent --show-error --location --retry 3 --max-time 300 --output "$file" "$CALICO_URL"
  printf '%s  %s\n' "${CALICO_SHA256#sha256:}" "$file" | sha256sum --check --status || die "Calico manifest checksum mismatch"
  printf '%s' "$file"
}

install_calico() {
  if kc -n kube-system get daemonset calico-node >/dev/null 2>&1; then
    # A cluster made before the pools existed must get them too.
    apply_checked "${SCRIPT_DIR}/edge/00-ippool.yaml"
    return 0
  fi
  local manifest crds_file
  manifest="$(fetch_calico)"
  # Apply Calico's CRDs first so default-ipv4-ippool and the annotated
  # envoy-gateway-system namespace exist before calico-node or Envoy Gateway start.
  WORK_DIR="$(mktemp -d "${STATE_DIR}/calico-crds.XXXXXX")"
  crds_file="${WORK_DIR}/crds.yaml"
  awk '
    BEGIN { doc = ""; is_crd = 0 }
    function flush() {
      if (is_crd) {
        printf "---\n%s", doc
      }
      doc = ""
      is_crd = 0
    }
    /^---$/ { flush(); next }
    {
      doc = doc $0 "\n"
      if ($0 ~ /^kind:[[:space:]]*CustomResourceDefinition[[:space:]]*$/) {
        is_crd = 1
      }
    }
    END { flush() }
  ' "$manifest" > "$crds_file"
  [[ -s "$crds_file" ]] || die "Calico manifest contains no CustomResourceDefinition"
  kc apply --server-side --force-conflicts -f "$crds_file"
  rm -rf -- "$WORK_DIR"
  WORK_DIR=""
  kc wait --for=condition=Established --timeout=120s crd/ippools.crd.projectcalico.org
  apply_checked "${SCRIPT_DIR}/edge/00-ippool.yaml"
  kc apply --server-side --force-conflicts -f "$manifest"
  kc -n kube-system rollout status daemonset/calico-node --timeout=300s
  kc -n kube-system rollout status deployment/calico-kube-controllers --timeout=300s
  kc wait --for=condition=Ready nodes --all --timeout=300s
}

# helm pull prints "Digest: sha256:..." for an OCI chart; the pin must match it.
pull_chart() {
  local ref="$1" expected="$2" version="$3" dest="$4" out
  out="$(helm pull "$ref" --version "$version" --destination "$dest" 2>&1)" || die "helm pull ${ref} failed"
  [[ "$out" == *"Digest: ${expected}"* ]] || die "digest of ${ref}:${version} differs from pins.env"
}

# A namespace outlives a timed-out `helm install`, so only a release that Helm
# reports as deployed lets an install step be skipped. Anything else (failed,
# pending) is installed again with `upgrade --install`.
release_deployed() {
  local release="$1" namespace="$2" deployed
  deployed="$(hm list --namespace "$namespace" --deployed --short --filter "^${release}\$" 2>/dev/null)" || return 1
  [[ "$deployed" == "$release" ]]
}

install_envoy_gateway() {
  if release_deployed eg envoy-gateway-system; then return 0; fi
  local dir="${STATE_DIR}/charts"
  mkdir -p "$dir"
  pull_chart "$ENVOY_GATEWAY_CRDS_CHART" "$ENVOY_GATEWAY_CRDS_CHART_DIGEST" "$ENVOY_GATEWAY_VERSION" "$dir"
  pull_chart "$ENVOY_GATEWAY_CHART" "$ENVOY_GATEWAY_CHART_DIGEST" "$ENVOY_GATEWAY_VERSION" "$dir"
  # Standard channel Gateway API CRDs plus the Envoy Gateway CRDs, then a
  # controller that does not own CRDs (same split as k8s/README.md).
  local applied
  applied="$(helm template eg-crds "${dir}/gateway-crds-helm-${ENVOY_GATEWAY_VERSION}.tgz" \
    --set crds.gatewayAPI.enabled=true --set crds.gatewayAPI.channel=standard \
    --set crds.envoyGateway.enabled=true | kc apply --server-side -o name -f -)"
  # The controller reads these types when it starts, so each must be Established
  # first (scripts/kind_gateway_api.py waits the same way).
  local -a crds=()
  mapfile -t crds < <(sed -n 's#^customresourcedefinition\.apiextensions\.k8s\.io/#crd/#p' <<<"$applied")
  [[ "${#crds[@]}" -gt 0 ]] || die "applying the Envoy Gateway CRDs produced no CustomResourceDefinition"
  kc wait --for=condition=Established --timeout=120s "${crds[@]}"
  hm upgrade --install eg "${dir}/gateway-helm-${ENVOY_GATEWAY_VERSION}.tgz" \
    --namespace envoy-gateway-system --create-namespace --set crds.enabled=false \
    --wait --timeout 300s
}

install_cert_manager() {
  if release_deployed cert-manager cert-manager; then return 0; fi
  local dir="${STATE_DIR}/charts"
  mkdir -p "$dir"
  pull_chart "$CERT_MANAGER_CHART" "$CERT_MANAGER_CHART_DIGEST" "$CERT_MANAGER_VERSION" "$dir"
  hm upgrade --install cert-manager "${dir}/cert-manager-${CERT_MANAGER_VERSION}.tgz" \
    --namespace cert-manager --create-namespace \
    --set crds.enabled=true --set config.gatewayAPI.enabled=true \
    --set clusterResourceNamespace=cert-manager --wait --timeout 300s
  kc wait --for=condition=Established --timeout=120s \
    crd/certificates.cert-manager.io crd/clusterissuers.cert-manager.io
}

# A server-side dry run first, so a field the pinned CRDs do not know stops the run.
apply_checked() {
  kc apply --server-side --dry-run=server -f "$1"
  kc apply --server-side -f "$1"
}

apply_edge_platform() {
  # Before any proxy Pod exists: who may ask for a trusted address pool.
  apply_checked "${SCRIPT_DIR}/edge/05-address-pools.yaml"
  apply_checked "${SCRIPT_DIR}/edge/10-issuer.yaml"
  apply_checked "${SCRIPT_DIR}/edge/00-gateway-class.yaml"
  kc wait --for=condition=Accepted gatewayclass/ue-kind --timeout=120s
}

apply_dependencies() {
  apply_checked "${SCRIPT_DIR}/deps/00-namespace.yaml"
  ensure_secrets
  kc -n "$NAMESPACE" create configmap postgres-roles-bootstrap \
    --from-file "${ROOT_DIR}/infrastructure/postgres-roles" --dry-run=client -o yaml | kc apply -f -
  apply_checked "${SCRIPT_DIR}/deps/10-postgres.yaml"
  kc -n "$NAMESPACE" rollout status statefulset/postgres --timeout=300s
  kc -n "$NAMESPACE" wait --for=condition=complete job/postgres-bootstrap --timeout=300s
  apply_checked "${SCRIPT_DIR}/deps/20-seaweedfs.yaml"
  apply_checked "${SCRIPT_DIR}/deps/30-spicedb.yaml"
  apply_checked "${SCRIPT_DIR}/deps/40-temporal-dev.yaml"
  # Feature flags: the repository's own manifests (k8s/flagd), digest-pinned and
  # with their own NetworkPolicy. The overlay drops the ServiceMonitor, whose CRD
  # (Prometheus Operator) this profile does not install.
  kc apply -k "${SCRIPT_DIR}/flagd"
  kc -n "$NAMESPACE" rollout status statefulset/minio --timeout=300s
  kc -n "$NAMESPACE" rollout status deployment/spicedb --timeout=300s
  kc -n "$NAMESPACE" rollout status deployment/temporal --timeout=300s
}

install_releases() {
  local tenant_id
  tenant_id="$(owner_value TENANT_ID)"
  local -a store_args=() app_args=()
  mapfile -t store_args < <(store_chart_args)
  mapfile -t app_args < <(app_chart_args "$tenant_id")
  hm upgrade --install "$STORE_RELEASE" "$STORE_CHART" --namespace "$NAMESPACE" \
    "${store_args[@]}" --wait --timeout 10m
  # The application release is installed without --wait. ws-hub dials its Redis
  # once, at start-up; when that fails it keeps running without the L2 cache and
  # reports "redis: not configured" (503) for good, so it never becomes Ready.
  # Redis belongs to this release and starts in parallel, so ws-hub is restarted
  # once Redis is Ready and only then are all workloads waited for.
  # REMOVE WHEN the deployed ws-hub image includes the Redis dial retry (the first
  # release after v1.0.1): drop the restart below and install with --wait.
  hm upgrade --install "$RELEASE" "$CHART" --namespace "$NAMESPACE" \
    "${app_args[@]}" --timeout 15m
  kc -n "$NAMESPACE" rollout status "statefulset/${RELEASE}-redis-master" --timeout=600s
  kc -n "$NAMESPACE" rollout restart "deployment/${RELEASE}-university-ecosystem-ws-hub"
  wait_for_release_workloads
}

# Returns non-zero instead of dying: the drill also calls it while cleaning up.
wait_for_release_workloads() {
  local -a workloads=()
  local workload
  mapfile -t workloads < <(kc -n "$NAMESPACE" get deployments,statefulsets \
    -l "app.kubernetes.io/instance=${RELEASE}" -o name)
  [[ "${#workloads[@]}" -gt 0 ]] || { log "ue-kind: release ${RELEASE} created no Deployment or StatefulSet"; return 1; }
  for workload in "${workloads[@]}"; do
    kc -n "$NAMESPACE" rollout status "$workload" --timeout=600s || return 1
  done
}

# The Helm migration Job runs Alembic and partition maintenance only. The Compose
# `migrations` service also runs the tenant bootstrap, without which nobody can
# register or sign in (docs/DEPLOY.md, ADR-053). The Job is cloned from the
# partition-maintenance CronJob, which already holds the schema-owner login and
# the network permissions the bootstrap needs.
bootstrap_tenant() {
  local tenant_id patch
  tenant_id="$(owner_value TENANT_ID)"
  if kc -n "$NAMESPACE" get job tenant-bootstrap >/dev/null 2>&1; then return 0; fi
  patch='[
    {"op":"add","path":"/spec/template/spec/containers/0/command","value":["python","-m","app.services.tenant_bootstrap"]},
    {"op":"add","path":"/spec/template/spec/containers/0/env/-","value":{"name":"MVP_TENANT_ID","value":"'"${tenant_id}"'"}},
    {"op":"add","path":"/spec/template/spec/containers/0/env/-","value":{"name":"MVP_TENANT_NAME","value":"University Ecosystem kind"}},
    {"op":"add","path":"/spec/template/spec/containers/0/env/-","value":{"name":"MVP_TENANT_SLUG","value":"ue-kind"}}
  ]'
  kc -n "$NAMESPACE" create job tenant-bootstrap \
    --from="cronjob/${RELEASE}-university-ecosystem-partition-maintenance" \
    --dry-run=client -o json \
    | kc patch --local -f - --type=json -p "$patch" -o json \
    | kc -n "$NAMESPACE" apply -f -
  kc -n "$NAMESPACE" wait --for=condition=complete job/tenant-bootstrap --timeout=300s
}

apply_edge() {
  local file
  for file in 20-gateway 30-routes 40-policies 50-network-policies; do
    apply_checked "${SCRIPT_DIR}/edge/${file}.yaml"
  done
  kc -n "$NAMESPACE" wait --for=condition=Programmed gateway/ue --timeout=300s
  kc -n "$NAMESPACE" wait --for=condition=Ready certificate/ue-kind-tls --timeout=120s
}

cmd_up() {
  require_digests
  preflight
  create_cluster
  install_calico
  install_envoy_gateway
  install_cert_manager
  apply_edge_platform
  apply_dependencies
  install_releases
  bootstrap_tenant
  apply_edge
  log "ue-kind: up. Run '$0 verify' next, then '$0 cert-export' to trust the edge certificate in a client."
}

# --- inspection -----------------------------------------------------------

cmd_status() {
  assert_owned
  kc get nodes
  kc -n "$NAMESPACE" get pods,gateway,httproute
  kc -n envoy-gateway-system get pods
}

# The edge certificate is self-signed, so the public certificate itself is what a
# client pins (curl --cacert). The private key is never read.
cmd_cert_export() {
  assert_owned
  local out="${STATE_DIR}/ue-kind-edge.crt"
  kc -n "$NAMESPACE" get secret ue-kind-tls -o 'jsonpath={.data.tls\.crt}' | base64 -d > "$out"
  printf '%s\n' "$out"
}

curl_edge() {
  curl --silent --show-error --max-time 20 --cacert "${STATE_DIR}/ue-kind-edge.crt" \
    --resolve "${PUBLIC_HOST}:${HTTPS_PORT}:127.0.0.1" "$@"
}

expect_status() {
  local want="$1" label="$2"
  shift 2
  local got
  got="$(curl_edge --output /dev/null --write-out '%{http_code}' "$@")" || got="error"
  if [[ "$got" == "$want" ]]; then
    printf 'PASS %s (%s)\n' "$label" "$got"
  else
    printf 'FAIL %s (want %s, got %s)\n' "$label" "$want" "$got"
    FAILURES=$((FAILURES + 1))
  fi
}

expect_header() {
  local name="$1" want="$2" headers
  headers="$(curl_edge --head "https://${PUBLIC_HOST}:${HTTPS_PORT}/healthz")" || headers=""
  if grep -iq "^${name}: ${want}" <<<"$headers"; then
    printf 'PASS header %s\n' "$name"
  else
    printf 'FAIL header %s (want %s)\n' "$name" "$want"
    FAILURES=$((FAILURES + 1))
  fi
}

ip_in_cidr() {
  local ip="${1:-}" cidr="${2:-}"
  local net prefix o1 o2 o3 o4 n1 n2 n3 n4
  [[ "$cidr" == */* ]] || return 1
  net="${cidr%/*}"
  prefix="${cidr#*/}"
  [[ "$prefix" =~ ^(0|[1-9][0-9]?)$ ]] && [[ "$prefix" -ge 0 && "$prefix" -le 32 ]] || return 1
  IFS=. read -r o1 o2 o3 o4 <<< "$ip" || return 1
  IFS=. read -r n1 n2 n3 n4 <<< "$net" || return 1
  local part
  for part in "${o1:-}" "${o2:-}" "${o3:-}" "${o4:-}" "${n1:-}" "${n2:-}" "${n3:-}" "${n4:-}"; do
    [[ "$part" =~ ^(0|[1-9][0-9]{0,2})$ ]] && [[ "$part" -ge 0 && "$part" -le 255 ]] || return 1
  done
  # Ensure exactly 4 dot-separated octets (no trailing dot or extra field).
  [[ "$ip" == "${o1}.${o2}.${o3}.${o4}" && "$net" == "${n1}.${n2}.${n3}.${n4}" ]] || return 1
  local ip_int=0 net_int=0 bit=0 rem=0 divisor=1
  ip_int=$(( o1 * 16777216 + o2 * 65536 + o3 * 256 + o4 ))
  net_int=$(( n1 * 16777216 + n2 * 65536 + n3 * 256 + n4 ))
  rem=$(( 32 - prefix ))
  while [[ "$bit" -lt "$rem" ]]; do
    divisor=$(( divisor * 2 ))
    bit=$(( bit + 1 ))
  done
  [[ "$(( ip_int / divisor ))" -eq "$(( net_int / divisor ))" ]]
}

# Every Pod of a proxy workload holds an address of its pool and no other Pod
# does: the next hop believes X-Forwarded-For from the whole range.
expect_pool() {
  local label="$1" cidr="$2" own="$3" all="$4" ip count=0 ok=1
  for ip in $own; do
    count=$((count + 1))
    if ! ip_in_cidr "$ip" "$cidr"; then
      printf 'FAIL %s pod address %s is outside %s\n' "$label" "$ip" "$cidr"
      ok=0
    fi
  done
  for ip in $all; do
    if ip_in_cidr "$ip" "$cidr" && [[ " ${own} " != *" ${ip} "* ]]; then
      printf 'FAIL pod address %s of another workload lies in %s\n' "$ip" "$cidr"
      ok=0
    fi
  done
  if [[ "$count" -eq 0 ]]; then
    printf 'FAIL no %s pod address found for %s check\n' "$label" "$cidr"
    ok=0
  fi
  if [[ "$ok" -eq 1 ]]; then
    printf 'PASS %s pod address(es) lie in %s, no other pod does\n' "$label" "$cidr"
  else
    FAILURES=$((FAILURES + 1))
  fi
}

# Expected results are what the routing table and policies are meant to produce;
# a FAIL is information about the profile, not necessarily a defect in the stack.
cmd_verify() {
  assert_owned
  cmd_cert_export >/dev/null
  FAILURES=0
  local base="https://${PUBLIC_HOST}:${HTTPS_PORT}"
  kc -n "$NAMESPACE" get pods --no-headers >/dev/null
  if [[ "$(kc -n envoy-gateway-system get pods -l 'app.kubernetes.io/managed-by=envoy-gateway,gateway.envoyproxy.io/owning-gateway-name=ue' --no-headers | wc -l)" -ge 1 ]]; then
    printf 'PASS NetworkPolicy selector matches the Envoy pods\n'
  else
    printf 'FAIL NetworkPolicy selector matches no Envoy pod\n'
    FAILURES=$((FAILURES + 1))
  fi
  local envoy_ips gateway_ips all_ips
  envoy_ips="$(kc -n envoy-gateway-system get pods -l 'app.kubernetes.io/managed-by=envoy-gateway,gateway.envoyproxy.io/owning-gateway-name=ue' -o 'jsonpath={.items[*].status.podIP}')" || envoy_ips=""
  gateway_ips="$(kc -n "$NAMESPACE" get pods -l "app.kubernetes.io/instance=${RELEASE},app.kubernetes.io/component=gateway" -o 'jsonpath={.items[*].status.podIP}')" || gateway_ips=""
  all_ips="$(kc get pods --all-namespaces -o 'jsonpath={.items[*].status.podIP}')" || die "cannot list the Pod addresses"
  expect_pool Envoy "$ENVOY_IPPOOL_CIDR" "$envoy_ips" "$all_ips"
  expect_pool gateway "$GATEWAY_IPPOOL_CIDR" "$gateway_ips" "$all_ips"
  expect_status 200 "edge liveness" "${base}/healthz"
  # The SSR index route redirects "/" to /dashboard (307), so a page that renders is
  # the evidence that the default route reaches the frontend.
  expect_status 200 "frontend through the edge" "${base}/login"
  expect_status 200 "JWKS reaches the backend" "${base}/.well-known/jwks.json"
  # A public read: Envoy to the gateway to the backend.
  expect_status 200 "API through the gateway" "${base}/api/v1/push/vapid-public-key"
  expect_status 308 "HTTP redirects to HTTPS" --noproxy '*' --resolve "${PUBLIC_HOST}:${HTTP_PORT}:127.0.0.1" "http://${PUBLIC_HOST}:${HTTP_PORT}/"
  expect_status 404 "storage write denied" -X POST "${base}/storage/uploads/avatars/x"
  expect_status 404 "storage private prefix denied" "${base}/storage/uploads/chat_attachments/x"
  expect_status 405 "TRACE rejected" -X TRACE "${base}/"
  # A WebSocket upgrade without a valid ticket must be refused by ws-hub itself
  # (401), which proves the route, the /ws/chat to /ws rewrite and the upgrade.
  # The user agent is in the access log and names this run's probe.
  local probe_agent
  probe_agent="ue-kind-verify-$(rand_hex 6)"
  expect_status 401 "WebSocket upgrade reaches ws-hub" \
    -H "User-Agent: ${probe_agent}" \
    -H 'Connection: Upgrade' -H 'Upgrade: websocket' -H 'Sec-WebSocket-Version: 13' \
    -H "Sec-WebSocket-Key: $(openssl rand -base64 16)" -H "Origin: ${base}" \
    "${base}/ws/chat?ticket=ue-kind-probe-ticket"
  expect_header strict-transport-security 'max-age=31536000; includeSubDomains; preload'
  expect_header x-content-type-options nosniff
  expect_header x-frame-options DENY
  expect_header referrer-policy no-referrer
  # The WebSocket probe above must appear in the Envoy access log, without its
  # path or ticket. Envoy flushes
  # its access log every ten seconds, so the line is awaited for up to thirty. The
  # log is captured before it is matched, so an empty or unreadable log is a FAIL
  # rather than a vacuous pass.
  local access_log="" line="" probe_line='"GET HTTP/1.1" "'
  for _ in {1..15}; do
    access_log="$(kc -n envoy-gateway-system logs -l 'app.kubernetes.io/managed-by=envoy-gateway,gateway.envoyproxy.io/owning-gateway-name=ue' --all-containers --tail=500 2>/dev/null)" || access_log=""
    line="$(grep -F -- "$probe_agent" <<<"$access_log")" || line=""
    [[ "$line" != *"$probe_line"* ]] || break
    sleep 2
  done
  if [[ "$line" != *"$probe_line"* ]]; then
    printf 'FAIL access log has no line for the WebSocket probe\n'
    FAILURES=$((FAILURES + 1))
  elif [[ "$line" != *'" 401 '* || "$access_log" == *'ue-kind-probe-ticket'* ]]; then
    printf 'FAIL access log contains a request path or query value, or not the refusal\n'
    FAILURES=$((FAILURES + 1))
  else
    printf 'PASS access log records the probe without its path or query\n'
  fi
  [[ "$FAILURES" -eq 0 ]] || die "${FAILURES} check(s) failed"
}

# Prints "<newest deployed revision> <status of the newest revision>".
release_revisions() {
  hm history "$RELEASE" --namespace "$NAMESPACE" | awk -F'\t' '
    NR > 1 {
      revision = $1; status = $3
      gsub(/ /, "", revision); gsub(/ /, "", status)
      if (status == "deployed") good = revision
      last = status
    }
    END { print (good == "" ? "none" : good), last }'
}

drill_rollback() {
  local revision="$DRILL_ROLLBACK_REV"
  DRILL_ROLLBACK_REV=""
  log "ue-kind: rolling back to revision ${revision}"
  hm rollback "$RELEASE" "$revision" --namespace "$NAMESPACE" --wait --timeout 15m || return 1
  wait_for_release_workloads
}

# What the drill must see while the bad release is in place: the Deployment did
# change, the image pull is what failed, and the old Pods still answer.
expect_stalled_frontend() {
  local deployment="${RELEASE}-university-ecosystem-frontend" image pods available line pulled=0
  image="$(kc -n "$NAMESPACE" get deployment "$deployment" -o 'jsonpath={.spec.template.spec.containers[0].image}')"
  [[ "$image" == *"@${DRILL_UNPULLABLE_DIGEST}" ]] || die "deployment ${deployment} was not changed to the unpullable image"
  pods="$(kc -n "$NAMESPACE" get pods \
    -l "app.kubernetes.io/instance=${RELEASE},app.kubernetes.io/component=frontend" \
    -o 'jsonpath={range .items[*]}{.spec.containers[0].image}{" "}{.status.containerStatuses[0].state.waiting.reason}{"\n"}{end}')"
  while IFS= read -r line; do
    case "$line" in
      *"@${DRILL_UNPULLABLE_DIGEST} ErrImagePull" | *"@${DRILL_UNPULLABLE_DIGEST} ImagePullBackOff") pulled=1 ;;
    esac
  done <<<"$pods"
  [[ "$pulled" -eq 1 ]] || die "the upgrade failed for another reason than the image pull: ${pods}"
  available="$(kc -n "$NAMESPACE" get deployment "$deployment" -o 'jsonpath={.status.availableReplicas}')"
  [[ "$available" =~ ^[1-9][0-9]*$ ]] || die "no frontend Pod is available during the failed release"
  FAILURES=0
  expect_status 200 "old pods keep serving" "https://${PUBLIC_HOST}:${HTTPS_PORT}/login"
  [[ "$FAILURES" -eq 0 ]] || die "the edge stopped serving during the failed release"
}

cmd_drill() {
  assert_owned
  require_digests
  local tenant_id component pod noted_rev last_status
  tenant_id="$(owner_value TENANT_ID)"
  local -a app_args=()
  mapfile -t app_args < <(app_chart_args "$tenant_id")

  # Noted before anything changes: this is where the drill returns to.
  read -r noted_rev last_status <<<"$(release_revisions)"
  [[ "$noted_rev" =~ ^[1-9][0-9]*$ ]] || die "release ${RELEASE} has no deployed Helm revision"
  if [[ "$last_status" != "deployed" ]]; then
    log "ue-kind: the last operation left the release ${last_status}"
    DRILL_ROLLBACK_REV="$noted_rev"
    drill_rollback || die "could not restore revision ${noted_rev}"
    read -r noted_rev last_status <<<"$(release_revisions)"
    [[ "$noted_rev" =~ ^[1-9][0-9]*$ ]] || die "release ${RELEASE} has no deployed Helm revision"
  fi

  for component in backend ws-hub; do
    pod="$(kc -n "$NAMESPACE" get pods \
      -l "app.kubernetes.io/instance=${RELEASE},app.kubernetes.io/component=${component}" \
      -o 'jsonpath={.items[0].metadata.name}')"
    [[ -n "$pod" ]] || die "no ${component} pod found for release ${RELEASE}"
    kc -n "$NAMESPACE" delete pod "$pod"
    kc -n "$NAMESPACE" rollout status "deployment/${RELEASE}-university-ecosystem-${component}" --timeout=600s
  done

  cmd_verify

  local frontend="deployment/${RELEASE}-university-ecosystem-frontend" noted_image restored_image
  noted_image="$(kc -n "$NAMESPACE" get "${frontend%/*}" "${frontend#*/}" -o 'jsonpath={.spec.template.spec.containers[0].image}')"
  [[ -n "$noted_image" ]] || die "no image found for ${frontend}"

  # The frontend image, because the migration hook runs the backend image: a bad
  # backend digest fails in the hook and no Deployment ever changes.
  DRILL_ROLLBACK_REV="$noted_rev"
  if hm upgrade "$RELEASE" "$CHART" --namespace "$NAMESPACE" "${app_args[@]}" --set-string "frontend.image.digest=${DRILL_UNPULLABLE_DIGEST}" --wait --timeout 5m; then
    die "the upgrade with an unpullable image unexpectedly succeeded"
  fi
  expect_stalled_frontend
  drill_rollback || die "rollback to revision ${noted_rev} failed"
  restored_image="$(kc -n "$NAMESPACE" get "${frontend%/*}" "${frontend#*/}" -o 'jsonpath={.spec.template.spec.containers[0].image}')"
  [[ "$restored_image" == "$noted_image" ]] || die "rollback left ${frontend} on ${restored_image}, not ${noted_image}"

  cmd_verify
}

# The password is read without echo and handed to the process on stdin, never as
# an argument or an environment value of kubectl itself.
cmd_create_admin() {
  assert_owned
  local email="${1:-}"
  [[ "$email" =~ ^[^[:space:]@]+@[^[:space:]@]+$ ]] || die "usage: $0 create-admin <email>"
  local password
  read -r -s -p "Admin password: " password
  printf '\n' >&2
  printf '%s\n' "$password" | kc -n "$NAMESPACE" exec -i "deploy/${RELEASE}-university-ecosystem-backend" -- \
    sh -c "IFS= read -r ADMIN_PASSWORD; export ADMIN_PASSWORD; exec python -m app.cli db create-admin --email \"\$1\" --full-name 'Campus Admin'" sh "$email"
}

cmd_down() {
  assert_owned
  kind delete cluster --name "$CLUSTER_NAME" --kubeconfig "$KUBECONFIG_FILE"
  rm -f -- "$OWNER_FILE" "$KUBECONFIG_FILE"
  log "ue-kind: deleted cluster ${CLUSTER_NAME} and its local record"
}

case "${1:-}" in
  preflight) preflight ;;
  render) cmd_render ;;
  up) cmd_up ;;
  status) cmd_status ;;
  verify) cmd_verify ;;
  drill) cmd_drill ;;
  cert-export) cmd_cert_export ;;
  create-admin) shift; cmd_create_admin "$@" ;;
  down) cmd_down ;;
  *) die "usage: $0 {preflight|render|up|status|verify|drill|cert-export|create-admin|down}" ;;
esac
