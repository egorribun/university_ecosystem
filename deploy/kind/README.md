# deploy/kind

The v1.1 deployment of the application in a local kind
cluster behind Envoy Gateway (run end to end once, on 2026-12-20). Start with the
[runbook](../../docs/runbooks/kind-envoy-deployment.md); the decision and its open
questions are in the proposed
[ADR-060](../../docs/adr/ADR-060-envoy-gateway-kind-deployment.md).

`ue-kind.sh` is the only entry point. It owns one cluster, `ue-v11-kind`, and
deletes nothing else.
