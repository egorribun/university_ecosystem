# Observability JSON examples

The [Grafana dashboard](grafana-dashboard.json),
[ws-hub dashboard](ws-hub-dashboard.json), and
[Prometheus alerts](prometheus-alerts.json) are portable reference examples.
The current Compose stack does not load or provision them. Their thresholds are
not production SLOs or release gates; review and adapt an example before
adopting it.

## Active configuration

- Compose Prometheus reads [prometheus.yml](../../infrastructure/observability/prometheus.yml),
  which loads `infrastructure/observability/alerts/*.yaml`. The current rules
  are in [gateway.yaml](../../infrastructure/observability/alerts/gateway.yaml),
  [backup.yaml](../../infrastructure/observability/alerts/backup.yaml),
  [ws-hub.yaml](../../infrastructure/observability/alerts/ws-hub.yaml)
  and [audit-chain.yaml](../../infrastructure/observability/alerts/audit-chain.yaml).
- Kubernetes rules are maintained separately in
  [prometheus-rules.yaml](../../k8s/monitoring/prometheus-rules.yaml).
- Compose Grafana provisions [datasources](../../infrastructure/observability/grafana/provisioning/datasources/datasources.yaml).
  It does not provision dashboards from this directory.

## Metric notes

The dashboard queries backend metrics defined in
[metrics.py](../../app/core/metrics.py). GPU collection uses the optional
`GPUtil` package, so `gpu_load_percent` can be absent when that package or a
supported GPU is unavailable. An empty GPU panel alone does not establish a
scrape failure.

The CSP example uses
`sum(rate(csp_reports_total{outcome="accepted"}[5m])) > 20`: more than 20 accepted
reports per second across all series, averaged over the preceding five minutes.
With `for: 5m`, the condition must stay true for five minutes before firing.
The annotation describes this unchanged threshold; the example does not define
an approved alert policy.

The "Audit chain" row and `audit-chain.yaml` query
`ue_audit_chain_check_timestamp_seconds`, served by the notifications worker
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
