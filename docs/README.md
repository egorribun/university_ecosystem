# University Ecosystem documentation

This directory holds the durable documentation for University Ecosystem: operations, architecture, API
and quality. Temporary execution notes and handoffs are not part of this index.

## Current audit status — 2026-11-29

The formal total is **512/512 (100.0%) accepted or resolved, 0 open**: **0S / 0P / 0U / 0N**.
[Scoped live E2E evidence](audits/AUDIT-2026-11-06-full-reassessment.md#scoped-aud-154-acceptance--2026-11-29) and [current complement](audits/AUDIT-2026-10-30-reconciliation.md#current-0-finding-reconciliation--2026-11-29).
This scoped decision does not imply full scan coverage, general CI or release acceptance.
Hosted evidence for the released v1.0.0 source is recorded in the
[release evidence record](audits/AUDIT-2026-11-06-full-reassessment.md#v100-release-evidence-record).

## Current secret-scanning inventory

**Secret-scanning inventory.**
- The current baseline contains 232 identities, after the
  [62 deleted-source identities were retired](adr/ADR-047-risk-based-quality-policy.md#deleted-source-baseline-retirement-2026-11-02).
- The detect-secrets disposition working tree contains 524 approved records.
  The cap is 525: the freeze change appends one more record, the commit identity of the frozen
  release candidate in `quality/frozen-rc.json`, and the counts here exclude it
  ([ADR-047](adr/ADR-047-risk-based-quality-policy.md#frozen-rc-commit-identity-and-the-525-record-cap-owner-approved-2026-12-03)).
- The Gitleaks approval covers 27 historical fingerprints, and Semgrep has 15 disposition rows.
- How the records grew:
  - At the integration snapshot on 2026-11-06, the working tree held 495 records. They were 363 previously active records, 106 previously owner-approved identities now materialized, 21 previously approved exact identities, and five newly approved exact identities.
  - The later owner-approved additions are recorded in [ADR-047](adr/ADR-047-risk-based-quality-policy.md) and in the [audit index](audits/INDEX.md).
  - Every addition originally expired on 2027-01-10 (five on 2027-01-09). The owner renewed all 524 records once, to review day 2026-12-15 and expiry 2027-03-15 ([ADR-047](adr/ADR-047-risk-based-quality-policy.md#expiry-renewal-disposition-ledger-verifier-and-dated-scanner-exceptions-owner-approved-2026-12-06)).
- The inventory is not evidence of a passing scan or required checks; each source SHA requires its own validation.
- All 74 required context/app pairs, blocking CodeQL, hooks and quality floors remain in force.

## Start here

- [Project overview and local startup](../README.md)
- [Configuration reference](../CONFIGURATION.md)
- [Contributing guide](CONTRIBUTING.md)
- [API documentation](api/README.md) and [API examples](API_EXAMPLES.md)
- [Test and quality guide](../TESTING.md)
- [MVP requirements (Russian)](superpowers/plans/University_Ecosystem_MVP.md)

## Architecture and contracts

- [Architecture decision records](adr/README.md)
- [API versioning policy](api_versioning.md)
- [Redis key contract](../contracts/redis-keys.md)
- [Localization guidelines](LOCALIZATION.md)

## Operations

- Deployment guide: [Russian](DEPLOY.md) and [English](DEPLOY.en.md)
- [Helm chart](../charts/university-ecosystem/README.md) and [Kubernetes notes](../k8s/README.md)
- Runbooks:
  - [database backup and restore](runbooks/database-backup-restore.md)
  - [restore drill for RPO and RTO](runbooks/restore-drill.md)
  - [Temporal network access](runbooks/temporal-network-access.md)
  - [S3 storage migration](runbooks/s3-seaweedfs-cutover.md)
  - [rejected-upload quarantine](runbooks/upload-quarantine.md)
  - [event image retention under tenant RLS](runbooks/event-image-retention.md)
  - [Alpine APK mirror](runbooks/alpine-apk-mirror.md)
  - [kind deployment behind Envoy Gateway (v1.1, prepared)](runbooks/kind-envoy-deployment.md)
  - [audit chain verification](runbooks/audit-chain.md)
- [Observability configuration and reference examples](observability/README.md)
- [Dependency cooldown emergency procedure](DEPENDENCY_COOLDOWN_EMERGENCY.md)
- [Manual MFA verification checklist](manual-mfa-checklist.md)

## MVP and quality

- [MVP master plan (Russian)](superpowers/plans/MVP_MASTER_PLAN.md): the single release plan, with
  stages 3–6, acceptance criteria, owner decisions and the `v1.1` backlog.
- [v1.0.0 release notes (Russian)](releases/v1.0.0.md): the release SHA, hosted evidence and signed image digests of the published release.
- [v1.0.1 release notes (Russian)](releases/v1.0.1.md): the release SHA, hosted evidence and image digests of the published patch release.
- [Current status (Russian)](superpowers/plans/STATUS.md): the single operational snapshot.
- [MVP traceability matrix (ТЗ §2–13)](testing/mvp-traceability-matrix.md)
- [ADR-047: risk-based quality policy](adr/ADR-047-risk-based-quality-policy.md)
  - Tier 0 and every migration require 100% coverage for every applicable metric.
  - Full mutation testing runs only in nightly or manual lanes, outside the MVP release gate.
  - Measured totals and changed lines stay at 100% (ADR-047 note of 2026-12-22).
- Key MVP decisions:
  - [ADR-049 MapLibre lazy-chunk budget](adr/ADR-049-maplibre-lazy-chunk-budget.md)
  - [ADR-050 security-release cooldown exceptions](adr/ADR-050-security-release-cooldown-exceptions.md)
  - [ADR-051 migration baseline squash](adr/ADR-051-mvp-migration-baseline-squash.md)
  - [ADR-052 backend SPIFFE transport](adr/ADR-052-backend-spiffe-transport.md)
  - [ADR-053 single-organization authentication](adr/ADR-053-operator-scoped-mvp-authentication.md)
  - [ADR-054 Docker Compose deployment target](adr/ADR-054-mvp-docker-compose-deployment-target.md)
  - [ADR-055 retention under tenant RLS](adr/ADR-055-retention-cleanup-under-tenant-rls.md)
  - [ADR-056 account lockout keyed on email](adr/ADR-056-account-lockout-keyed-on-email.md) (superseded by ADR-063)
  - [ADR-057 flat, minimal design system](adr/ADR-057-flat-minimal-design-system.md)
  - [ADR-058 production-mode Go services and internal TLS](adr/ADR-058-production-internal-tls.md)
  - [ADR-059 verified copies of the exact Alpine package pins](adr/ADR-059-alpine-apk-mirror.md)
  - [ADR-060 Envoy Gateway and Gateway API for the v1.1 kind deployment (proposed)](adr/ADR-060-envoy-gateway-kind-deployment.md)
  - [ADR-061 per-mutant equivalent registry](adr/ADR-061-per-mutant-equivalent-registry.md)
  - [ADR-062 removal of the Spotify integration](adr/ADR-062-remove-spotify-integration.md)
  - [ADR-063 login lockout by email and client address](adr/ADR-063-login-lockout-email-and-client-address.md)
  - [ADR-064 removal of semantic search](adr/ADR-064-remove-semantic-search.md)
  - [ADR-065 removal of self-service data export and account deletion](adr/ADR-065-remove-own-data-export-and-account-deletion.md)
  - [ADR-066 news and events are searched in PostgreSQL](adr/ADR-066-search-in-postgresql.md)
  - [ADR-067 presence is recorded by ws-hub](adr/ADR-067-presence-under-ws-hub.md)
  - [ADR-068 signed head mark of each audit hash chain](adr/ADR-068-signed-audit-chain-head.md)
- Testing guides:
  - [quality dashboard](testing/dashboard.md)
  - [CI check catalog runbook](testing/ci-check-catalog-runbook.md)
  - [nightly test-order check](testing/ci-check-catalog-runbook.md#nightly-test-order-check)
  - [i18n gate](testing/i18n-gate.md)
  - [flaky-test audit runbook](testing/flaky-test-audit-runbook.md)
  - [performance regression baseline](testing/performance-regression-baseline.md)
  - [performance lab protocol (v1.1)](testing/performance-lab-protocol.md)
  - [React Compiler facade integration](testing/react-compiler-facade-integration.md)
- Audit material:
  - [audit index and retention policy](audits/INDEX.md)
  - [full platform audit, October 2026](audits/AUDIT-2026-10.md)
  - dated reviews under `audits/` are history that the audit documents cite; they are not
    current plans
- [Machine-enforced quality contract](../quality/quality-contract.json)

Legacy audit and plan archives were reconciled and removed from the working tree, without rewriting Git
history. The audit index records the private rescue bundle and its recovery procedure.

## Documentation ownership

| Subject | Canonical source |
| --- | --- |
| Product requirements | [MVP requirements](superpowers/plans/University_Ecosystem_MVP.md) |
| Priorities, acceptance and v1.1 backlog | [MVP master plan](superpowers/plans/MVP_MASTER_PLAN.md) |
| Current checkpoint and next actions | [STATUS](superpowers/plans/STATUS.md) |
| Architecture and policy decisions | [ADRs](adr/README.md) |
| Enforced quality and check inventory | [Quality contract](../quality/quality-contract.json), [testing guide](../TESTING.md) and [CI catalog](../quality/ci-check-catalog.json) |
| Operator procedures | Deployment ([RU](DEPLOY.md), [EN](DEPLOY.en.md)) and [runbooks](runbooks/) |
| Finding traceability and historical retention | [Audit index](audits/INDEX.md) |
| Current open findings | [Current complement](audits/AUDIT-2026-10-30-reconciliation.md#current-0-finding-reconciliation--2026-11-29) |

Update the canonical source before you adjust summaries or translations. Keep commands, versions and
configuration descriptions aligned with the executable configuration. Change a generated document
through its generator, and verify the output. Record runtime results with their source revision and
scope; a historical pass does not certify a later checkout.
