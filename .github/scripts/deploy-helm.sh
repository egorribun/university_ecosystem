#!/usr/bin/env bash
set -euo pipefail

mode="${1:-}"
chart="charts/university-ecosystem"

# The one organization this deployment serves (ADR-053, docs/DEPLOY.md "Tenant"):
# without it nobody can register or log in. A production release must name it with a
# canonical UUID, checked here before any Helm or cluster call. It is an identifier,
# not a secret, but the value is only ever passed as one argv element and never echoed.
tenant_uuid_pattern='^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
tenant_args=()
if [[ "${MVP_TENANT_ID:-}" =~ $tenant_uuid_pattern ]]; then
  tenant_args=(--set-string "backend.config.mvpTenantId=$MVP_TENANT_ID")
else
  tenant_problem="is not set"
  if [[ -n "${MVP_TENANT_ID:-}" ]]; then
    tenant_problem="is not a canonical UUID"
  fi
  if [[ "${DEPLOY_ENVIRONMENT:-}" == "production" ]]; then
    echo "MVP_TENANT_ID $tenant_problem. A production deployment needs the UUID of the existing active organization in the MVP_TENANT_ID variable of the 'production' GitHub Environment; see docs/DEPLOY.md, section \"Tenant\"." >&2
    exit 1
  fi
  echo "::warning::MVP_TENANT_ID $tenant_problem; this release is deployed without a tenant, so nobody can register or log in until one is configured (docs/DEPLOY.md, section \"Tenant\")." >&2
fi

test -s "$chart/Chart.lock" || {
  echo "Pinned Helm dependency lock is missing or empty: $chart/Chart.lock" >&2
  exit 1
}
dependency_status="$(helm dependency list "$chart")"
actual_dependencies="$(awk 'NR > 1 && NF {print $1 "|" $3 "|" $4}' <<< "$dependency_status")"
expected_dependencies=$'redis|file://../redis-compat|ok\nnats|https://nats-io.github.io/k8s/helm/charts/|ok'
if [[ "$actual_dependencies" != "$expected_dependencies" ]]; then
  echo "Helm dependencies do not match the reviewed Chart.lock contract." >&2
  printf '%s\n' "$dependency_status" >&2
  exit 1
fi

required=(
  DEPLOY_ENVIRONMENT K8S_NAMESPACE HELM_RELEASE_NAME HELM_VALUES_FILE
  CONNECTIONS_SECRET_NAME APPLICATION_SECRETS_NAME REGISTRY GITHUB_REPOSITORY
  DEPLOY_VERSION
  BACKEND_IMAGE_DIGEST FRONTEND_IMAGE_DIGEST GATEWAY_IMAGE_DIGEST
  FILE_PROCESSOR_IMAGE_DIGEST WS_HUB_IMAGE_DIGEST
)
for name in "${required[@]}"; do
  if [[ -z "${!name:-}" ]]; then
    echo "Required Helm input '$name' is empty." >&2
    exit 1
  fi
done

cwv_enabled=false
release_args=()
if [[ "$DEPLOY_ENVIRONMENT" == "staging" || "$DEPLOY_ENVIRONMENT" == "production" ]]; then
  release_required=(
    DEPLOYMENT_URL CWV_EXPORT_OIDC_SUBJECT FRONTEND_HOST API_HOST
    TLS_SECRET_NAME CERT_MANAGER_ISSUER_NAME ELASTICSEARCH_URL FLAGD_HOST
    OTLP_ENDPOINT MINIO_ENDPOINT TEMPORAL_HOST REDIS_IMAGE_DIGEST
    REDIS_METRICS_IMAGE_DIGEST NATS_IMAGE_DIGEST SMTP_HOST MAIL_FROM
  )
  for name in "${release_required[@]}"; do
    if [[ -z "${!name:-}" ]]; then
      echo "Required release Helm input '$name' is empty." >&2
      exit 1
    fi
  done
  issuer_kind="Issuer"
  if [[ "$DEPLOY_ENVIRONMENT" == "production" ]]; then
    issuer_kind="ClusterIssuer"
  fi
  release_args=(
    --set "global.security.allowInsecureImages=false"
    --set-string "redis.image.registry=docker.io"
    --set-string "redis.image.repository=redis"
    --set-string "redis.image.tag=7.4.11-alpine"
    --set-string "redis.metrics.image.registry=docker.io"
    --set-string "redis.metrics.image.repository=oliver006/redis_exporter"
    --set-string "nats.image.registry=docker.io"
    --set-string "nats.image.repository=nats"
    --set-string "nats.container.image.registry=docker.io"
    --set-string "nats.container.image.repository=nats"
    --set-string "backend.config.elasticsearchURL=$ELASTICSEARCH_URL"
    --set-string "backend.config.flagdHost=$FLAGD_HOST"
    --set-string "backend.config.storageS3EndpointURL=https://$MINIO_ENDPOINT"
    --set-string "gateway.config.otelEndpoint=$OTLP_ENDPOINT"
    --set-string "wsHub.config.allowedOrigins[0]=https://$FRONTEND_HOST"
    --set-string "wsHub.config.otelEndpoint=$OTLP_ENDPOINT"
    --set-string "fileProcessor.config.minioEndpoint=$MINIO_ENDPOINT"
    --set-string "fileProcessor.config.temporalHost=$TEMPORAL_HOST"
    --set-string "fileProcessor.config.otlpEndpoint=$OTLP_ENDPOINT"
    --set-string "global.jwtIssuer=https://$API_HOST"
    --set-string "ingress.issuer.kind=$issuer_kind"
    --set-string "ingress.issuer.name=$CERT_MANAGER_ISSUER_NAME"
    --set-string "ingress.hosts[0].host=$FRONTEND_HOST"
    --set-string "ingress.hosts[1].host=$API_HOST"
    --set-string "ingress.tls[0].secretName=$TLS_SECRET_NAME"
    --set-string "ingress.tls[0].hosts[0]=$FRONTEND_HOST"
    --set-string "ingress.tls[0].hosts[1]=$API_HOST"
    --set-string "redis.image.digest=$REDIS_IMAGE_DIGEST"
    --set-string "redis.metrics.image.digest=$REDIS_METRICS_IMAGE_DIGEST"
    --set-string "nats.image.digest=$NATS_IMAGE_DIGEST"
    --set-string "nats.container.image.digest=$NATS_IMAGE_DIGEST"
  )
  # Production runs internal backend HTTP over SPIFFE/SPIRE
  # mTLS. The chart fails the render unless the values file also supplies the trust
  # domain and the workload SPIFFE IDs, so no production render can omit them silently.
  if [[ "$DEPLOY_ENVIRONMENT" == "production" ]]; then
    release_args+=(--set "internalHttpMTLS.enabled=true")
  fi
  # The production campus runs on Moscow time. Staging
  # and development keep the application default (UTC).
  if [[ "$DEPLOY_ENVIRONMENT" == "production" ]]; then
    release_args+=(--set-string "backend.config.campusTimezone=Europe/Moscow")
  fi
  # External MinIO and Elasticsearch endpoints need owner-declared TCP 443
  # CIDRs. Fail closed here with a clear message; never default to public egress.
  endpoint_is_external() {
    local value="$1" host
    value="${value#*://}"
    value="${value%%[/?#]*}"
    value="${value##*@}"
    host="${value%%:*}"
    [[ -n "$host" ]] || return 1
    if [[ "$host" =~ ^[a-z0-9]([-a-z0-9]*[a-z0-9])?$ ]]; then
      return 1
    fi
    if [[ "$host" == *".$K8S_NAMESPACE.svc" || "$host" == *".$K8S_NAMESPACE.svc.cluster.local" ]]; then
      return 1
    fi
    return 0
  }
  if endpoint_is_external "$MINIO_ENDPOINT" && [[ -z "${MINIO_EGRESS_CIDRS:-}" ]]; then
    echo "MINIO_ENDPOINT is external; set MINIO_EGRESS_CIDRS to comma-separated owner-verified CIDRs for TCP 443." >&2
    exit 1
  fi
  if endpoint_is_external "$ELASTICSEARCH_URL" && [[ -z "${ELASTICSEARCH_EGRESS_CIDRS:-}" ]]; then
    echo "ELASTICSEARCH_URL is external; set ELASTICSEARCH_EGRESS_CIDRS to comma-separated owner-verified CIDRs for TCP 443." >&2
    exit 1
  fi
  IFS=',' read -r -a minio_egress_cidrs <<< "${MINIO_EGRESS_CIDRS:-}"
  minio_out_idx=0
  for index in "${!minio_egress_cidrs[@]}"; do
    cidr="${minio_egress_cidrs[$index]//[[:space:]]/}"
    [[ -n "$cidr" ]] || continue
    release_args+=(--set-string "networkPolicy.fileProcessorHTTPSEgress.egressCIDRs[$minio_out_idx]=$cidr")
    minio_out_idx=$((minio_out_idx + 1))
  done
  IFS=',' read -r -a elasticsearch_egress_cidrs <<< "${ELASTICSEARCH_EGRESS_CIDRS:-}"
  es_out_idx=0
  for index in "${!elasticsearch_egress_cidrs[@]}"; do
    cidr="${elasticsearch_egress_cidrs[$index]//[[:space:]]/}"
    [[ -n "$cidr" ]] || continue
    release_args+=(--set-string "networkPolicy.outboxWorkerHTTPSEgress.egressCIDRs[$es_out_idx]=$cidr")
    es_out_idx=$((es_out_idx + 1))
  done
  # Outgoing mail and Web Push. Unset optional inputs keep the values file and the
  # chart defaults; the SMTP password and the VAPID private key stay in the
  # application Secret. --set-literal: a sender name may hold commas or braces.
  release_args+=(--set-literal "smtp.host=$SMTP_HOST" --set-literal "smtp.from=$MAIL_FROM")
  if [[ -n "${SMTP_PORT:-}" ]]; then
    if [[ ! "$SMTP_PORT" =~ ^[0-9]{1,5}$ ]]; then
      echo "SMTP_PORT must be a TCP port number." >&2
      exit 1
    fi
    release_args+=(--set "smtp.port=$SMTP_PORT")
  fi
  case "${SMTP_SECURITY:-}" in
    "") ;;
    starttls | ssl) release_args+=(--set-string "smtp.security=$SMTP_SECURITY") ;;
    *)
      echo "SMTP_SECURITY must be starttls or ssl." >&2
      exit 1
      ;;
  esac
  if [[ -n "${SMTP_USER:-}" ]]; then
    release_args+=(--set-literal "smtp.user=$SMTP_USER")
  fi
  if [[ -n "${VAPID_PUBLIC_KEY:-}" ]]; then
    release_args+=(--set-literal "webPush.publicKey=$VAPID_PUBLIC_KEY")
  fi
  if [[ -n "${VAPID_SUBJECT:-}" ]]; then
    release_args+=(--set-literal "webPush.subject=$VAPID_SUBJECT")
  fi
  IFS=',' read -r -a smtp_egress_cidrs <<< "${SMTP_EGRESS_CIDRS:-}"
  smtp_out_idx=0
  for index in "${!smtp_egress_cidrs[@]}"; do
    cidr="${smtp_egress_cidrs[$index]//[[:space:]]/}"
    [[ -n "$cidr" ]] || continue
    release_args+=(--set-string "smtp.egressCIDRs[$smtp_out_idx]=$cidr")
    smtp_out_idx=$((smtp_out_idx + 1))
  done
fi
if [[ "$DEPLOY_ENVIRONMENT" == "staging" ]]; then
  cwv_enabled=true
  for name in DEPLOY_VERSION DEPLOYMENT_URL GITHUB_RUN_ID GITHUB_RUN_ATTEMPT CWV_EXPORT_OIDC_SUBJECT; do
    if [[ -z "${!name:-}" ]]; then
      echo "Required staging CWV input '$name' is empty." >&2
      exit 1
    fi
  done
fi
cwv_release_sha="${DEPLOY_VERSION:-0000000000000000000000000000000000000000}"
cwv_deployment_url="${DEPLOYMENT_URL:-https://disabled.invalid}"
cwv_run_id="${GITHUB_RUN_ID:-1}"
cwv_run_attempt="${GITHUB_RUN_ATTEMPT:-1}"
cwv_deployed_at="${CWV_DEPLOYED_AT:-1970-01-01T00:00:00Z}"

common_args=(
  --values "$HELM_VALUES_FILE"
  --set-string "global.environment=$DEPLOY_ENVIRONMENT"
  --set-string "global.imageRegistry="
  --set-string "global.imageTag=$DEPLOY_VERSION"
  --set-string "backend.image.repository=$REGISTRY/$GITHUB_REPOSITORY/backend"
  --set-string "backend.image.digest=$BACKEND_IMAGE_DIGEST"
  --set-string "redis.metrics.passwordFileInitImage.repository=$REGISTRY/$GITHUB_REPOSITORY/backend"
  --set-string "redis.metrics.passwordFileInitImage.tag=$DEPLOY_VERSION"
  --set-string "redis.metrics.passwordFileInitImage.digest=$BACKEND_IMAGE_DIGEST"
  --set-string "redis.metrics.passwordFileInitImage.pullPolicy=Always"
  --set "cwv.rumEnabled=$cwv_enabled"
  --set-string "cwv.releaseSHA=$cwv_release_sha"
  --set-string "cwv.frontendImageDigest=$FRONTEND_IMAGE_DIGEST"
  --set "cwv.deploymentRunID=$cwv_run_id"
  --set "cwv.deploymentRunAttempt=$cwv_run_attempt"
  --set-string "cwv.deploymentURL=$cwv_deployment_url"
  --set-string "cwv.deployedAt=$cwv_deployed_at"
  --set-string "cwv.allowedOrigins[0]=$cwv_deployment_url"
  --set "cwv.exportOIDC.enabled=$cwv_enabled"
  --set-string "cwv.exportOIDC.repository=$GITHUB_REPOSITORY"
  --set-string "cwv.exportOIDC.workflowRef=$GITHUB_REPOSITORY/.github/workflows/cwv-field-certification.yml@refs/heads/main"
  --set-string "cwv.exportOIDC.subject=${CWV_EXPORT_OIDC_SUBJECT:-disabled}"
  --set-string "frontend.image.repository=$REGISTRY/$GITHUB_REPOSITORY/frontend"
  --set-string "frontend.image.digest=$FRONTEND_IMAGE_DIGEST"
  --set-string "wsHub.image.repository=$REGISTRY/$GITHUB_REPOSITORY/ws-hub"
  --set-string "wsHub.image.digest=$WS_HUB_IMAGE_DIGEST"
  --set-string "gateway.image.repository=$REGISTRY/$GITHUB_REPOSITORY/gateway"
  --set-string "gateway.image.digest=$GATEWAY_IMAGE_DIGEST"
  --set-string "fileProcessor.image.repository=$REGISTRY/$GITHUB_REPOSITORY/file-processor"
  --set-string "fileProcessor.image.digest=$FILE_PROCESSOR_IMAGE_DIGEST"
  --set-string "outboxWorker.image.repository=$REGISTRY/$GITHUB_REPOSITORY/backend"
  --set-string "outboxWorker.image.digest=$BACKEND_IMAGE_DIGEST"
  --set-string "connections.existingSecret=$CONNECTIONS_SECRET_NAME"
  --set-string "applicationSecrets.existingSecret=$APPLICATION_SECRETS_NAME"
  --set fileProcessor.enabled=true
  --set outboxWorker.enabled=true
  --set deploymentContract.enabled=false
  "${release_args[@]}"
  "${tenant_args[@]}"
)

case "$mode" in
  render)
    helm template "$HELM_RELEASE_NAME" "$chart" \
      --namespace "$K8S_NAMESPACE" \
      "${common_args[@]}"
    ;;
  render-secret-contract)
    helm template "$HELM_RELEASE_NAME" "$chart" \
      --namespace "$K8S_NAMESPACE" \
      "${common_args[@]}" \
      --set deploymentContract.enabled=true \
      --show-only templates/deployment-contract.yaml
    ;;
  lint)
    helm lint --strict "$chart" "${common_args[@]}"
    ;;
  upgrade)
    helm upgrade --install "$HELM_RELEASE_NAME" "$chart" \
      --namespace "$K8S_NAMESPACE" \
      "${common_args[@]}" \
      --rollback-on-failure \
      --wait=legacy \
      --wait-for-jobs \
      --timeout 15m \
      --history-max 10
    ;;
  *)
    echo "Usage: $0 {render|render-secret-contract|lint|upgrade}" >&2
    exit 2
    ;;
esac
