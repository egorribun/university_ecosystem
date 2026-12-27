# Observability JSON example

The [ws-hub dashboard](ws-hub-dashboard.json) is a portable reference example.
The current Compose stack does not load or provision it. Its thresholds are not
production SLOs or release gates; review and adapt before adopting it.

## Active configuration

- Compose Prometheus reads [prometheus.yml](../../infrastructure/observability/prometheus.yml),
  which loads `infrastructure/observability/alerts/*.yaml`. The current rules
  are in [gateway.yaml](../../infrastructure/observability/alerts/gateway.yaml),
  [backup.yaml](../../infrastructure/observability/alerts/backup.yaml)
  and [ws-hub.yaml](../../infrastructure/observability/alerts/ws-hub.yaml).
- Kubernetes rules are maintained separately in
  [prometheus-rules.yaml](../../k8s/monitoring/prometheus-rules.yaml).
- Compose Grafana provisions [datasources](../../infrastructure/observability/grafana/provisioning/datasources/datasources.yaml).
  It does not provision dashboards from this directory.

## Metric notes

`ws-hub-dashboard.json` and `ws-hub.yaml` query `ws_hub_*` metrics declared in
[metrics.go](../../services/ws-hub/pkg/hub/metrics.go) plus `go_goroutines`,
`process_resident_memory_bytes` (exposed via `promhttp.Handler()` in
[main.go](../../services/ws-hub/main.go)), and Prometheus `up`.
`ws-hub.yaml` contains factual alerts only (`WsHubDown` and
`WsHubBroadcastDrops`); proposed latency, memory, and goroutine limits are
documented in
[performance-lab-protocol.md](../testing/performance-lab-protocol.md), not in
alert expressions.
