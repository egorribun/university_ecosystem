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

- The chart annotates the backend (`9104`), outbox worker (`9105`), gateway,
  ws-hub and notifications worker (deployed by default, with `file-processor`
  and the Temporal server also annotated when enabled) for scraping. In
  Kubernetes, Prometheus scrapes the backend on its dedicated scrape-only
  listener (`9104`, exposing `db_pool_*` and backend metrics without exposing
  `/metrics` publicly); Docker Compose keeps its existing setup.
- In Kubernetes, the backend runs a single worker process per pod so scraped
  metrics represent the whole pod. In Docker Compose, the backend runs several
  worker processes without Prometheus multiprocess mode, so one scrape reads the
  counters of one process.
- The notifications worker exports its scheduler and audit-chain metrics only. Notification
  delivery counters come from the backend process alone.
- In Kubernetes, Prometheus scrapes the outbox worker on its dedicated listener
  (`9105`). In Docker Compose the outbox worker has no metrics listener: nothing
  scrapes its `outbox_events_processed_total`,
  `outbox_event_processing_duration_seconds`, `outbox_pending_events_total` and
  `outbox_dlq_events_total`.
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
In `ws-hub-dashboard.json`, those last three queries filter by `job="ws-hub"`,
matching Compose Prometheus; Kubernetes scrapes may use a different `job` label.
`ws-hub.yaml` contains factual alerts only (`WsHubDown` and
`WsHubBroadcastDrops`); proposed latency, memory, and goroutine limits are
documented in
[performance-lab-protocol.md](../testing/performance-lab-protocol.md), not in
alert expressions.
