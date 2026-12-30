# Observability boards

Compose Grafana loads the [platform dashboard](grafana-dashboard.json) and the
[ws-hub dashboard](ws-hub-dashboard.json) into the folder "University
Ecosystem". They are read-only in the UI: change the JSON here.

## Active configuration

- Compose Prometheus reads [prometheus.yml](../../infrastructure/observability/prometheus.yml),
  which loads `infrastructure/observability/alerts/*.yaml`. The current rules
  are in [gateway.yaml](../../infrastructure/observability/alerts/gateway.yaml),
  [backup.yaml](../../infrastructure/observability/alerts/backup.yaml),
  [ws-hub.yaml](../../infrastructure/observability/alerts/ws-hub.yaml)
  and [audit-chain.yaml](../../infrastructure/observability/alerts/audit-chain.yaml).
- Kubernetes rules are maintained separately in
  [prometheus-rules.yaml](../../k8s/monitoring/prometheus-rules.yaml).
- Compose Grafana provisions [datasources](../../infrastructure/observability/grafana/provisioning/datasources/datasources.yaml)
  and, through [dashboards.yaml](../../infrastructure/observability/grafana/provisioning/dashboards/dashboards.yaml),
  the two dashboards of this directory.
- The Helm chart ships neither Prometheus nor Grafana. Import the two JSON files
  into the cluster's own Grafana.

## What the panels can show

- The chart annotates the gateway, ws-hub and notifications worker (deployed by
  default, with `file-processor` and the Temporal server also annotated when
  enabled) for scraping. It does not enable the backend `/metrics` endpoint, so
  backend panels stay empty in Kubernetes unless the operator adds it.
- The backend runs several worker processes without Prometheus multiprocess
  mode. One scrape reads the counters of one process.
- The notifications worker exports its scheduler and audit-chain metrics only. Notification
  delivery counters come from the backend process alone.
- The outbox worker has no metrics listener: nothing scrapes its
  `outbox_events_processed_total`, `outbox_event_processing_duration_seconds`,
  `outbox_pending_events_total` and `outbox_dlq_events_total`.
- A counter with labels has no series before its first event, so its panel
  starts empty.

## Metric notes

The platform dashboard queries the backend, gateway and notifications-worker
metrics. A test fails when a panel names a series that nothing exports.

The "Audit chain" row and `audit-chain.yaml` query
`ue_audit_chain_check_timestamp_seconds` and `ue_audit_chain_faulty_chains`, served by the notifications worker
([audit_chain_check.py](../../app/services/audit_chain_check.py)).

`ws-hub-dashboard.json` and `ws-hub.yaml` query `ws_hub_*` metrics declared in
[metrics.go](../../services/ws-hub/pkg/hub/metrics.go) plus `go_goroutines`,
`process_resident_memory_bytes` (exposed via `promhttp.Handler()` in
[main.go](../../services/ws-hub/main.go)), and Prometheus `up`.
`ws-hub.yaml` contains factual alerts only (`WsHubDown` and
`WsHubBroadcastDrops`); proposed latency, memory, and goroutine limits are
documented in
[performance-lab-protocol.md](../testing/performance-lab-protocol.md), not in
alert expressions.
