# deploy/kind

Prepared, not yet run: the v1.1 deployment of the application in a local kind
cluster behind Envoy Gateway. Start with the
[runbook](../../docs/runbooks/kind-envoy-deployment.md); the decision and its open
questions are in the draft
[ADR-059](../../docs/adr/ADR-059-envoy-gateway-kind-deployment.md) (the number is a
placeholder).

`ue-kind.sh` is the only entry point. It owns one cluster, `ue-v11-kind`, and
deletes nothing else.
