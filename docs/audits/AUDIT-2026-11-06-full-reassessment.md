# Full audit reassessment — 2026-11-17 UTC

## v1.0.0 release evidence record

The formal total is unchanged at **512/512 (100.0%) accepted or resolved, 0 open**: **0S / 0P / 0U / 0N**. This section adds no finding and changes no audit decision. It records the hosted evidence for the released source, published 2026-12-18, so that the [release notes](../releases/v1.0.0.md) and [STATUS](../superpowers/plans/STATUS.md) can cite one place. Hosted runs only; no local run is evidence here.

- Candidate X `2c505dd4ed588263e6b39ef083d34d98c86304ed`: protected `main` after [PR 1835](https://github.com/egorribun/university_ecosystem/pull/1835), with `quality/frozen-rc.json` still `null`.
  - [Push CI run 50198537962](https://github.com/egorribun/university_ecosystem/actions/runs/50198537962) (`CI - Matrix Expansion`) succeeded.
  - Full Core, [run 50198581243, job 154822014048](https://github.com/egorribun/university_ecosystem/actions/runs/50198581243/job/154822014048), `workflow_dispatch`, attempt 1: `live E2E counts passed=268 skipped=8`, `live E2E skip accounting=verified count=8`, no failed and no flaky case. [Receipt artifact 17187314528](https://github.com/egorribun/university_ecosystem/actions/runs/50198581243/artifacts/17187314528). The "Validate frozen-RC full-smoke request" job of that run fails by design while the manifest is `null`, which makes the run conclusion `failure`; the Core job is the evidence.
- Release source Y `48c0365f0c6073c843700e55d400c5fc3395e90f`: the merge commit of [PR 1836](https://github.com/egorribun/university_ecosystem/pull/1836), which changes exactly `quality/frozen-rc.json` and the one reserved disposition record (index 524). X is an ancestor of Y, and neither changed file enters a release image ([ADR-047](../adr/ADR-047-risk-based-quality-policy.md#frozen-rc-commit-identity-and-the-525-record-cap-owner-approved-2026-12-03)).
  - [Push CI run 50212955245](https://github.com/egorribun/university_ecosystem/actions/runs/50212955245) (`CI - Matrix Expansion`, attempt 1): the jobs of all 12 required release checks of `quality/release-required-checks.json` (`push_main`) succeeded. The other push runs on Y succeeded as well.
  - Full Core on Y, [run 50212999232, job 154861844491](https://github.com/egorribun/university_ecosystem/actions/runs/50212999232/job/154861844491), attempt 1: `passed=268 skipped=8`, `skip accounting=verified count=8`. [Receipt artifact 17193234455](https://github.com/egorribun/university_ecosystem/actions/runs/50212999232/artifacts/17193234455).
  - Frozen-RC full smoke on X, [same run, job 154862681668](https://github.com/egorribun/university_ecosystem/actions/runs/50212999232/job/154862681668), attempt 1: `passed=268 skipped=8`, `skip accounting=verified count=8`. [Receipt artifact 17193828100](https://github.com/egorribun/university_ecosystem/actions/runs/50212999232/artifacts/17193828100). Core on X and on Y and the smoke on X are three full live runs on unchanged source.
- Images and release: six images from [build-release-images run 50284151908](https://github.com/egorribun/university_ecosystem/actions/runs/50284151908) (attempt 1), `release-image-manifest.json` SHA-256 `f22011e255f2329ed0e6c6906975a423743a63f3ecd5542055b3f32301b95c02`. [Release run 50288777423](https://github.com/egorribun/university_ecosystem/actions/runs/50288777423) created tag `v1.0.0`; its GitHub publication step failed because the generated notes for 9866 commits exceeded GitHub's 125000-character release body limit, so the Release page was created by hand with the same two manifest assets. The digests are listed in the [release notes](../releases/v1.0.0.md#образы).
- Withdrawn earlier candidates (no image, no tag): X `0f9ee5cc4cc056eb304a55fd303a3cae07a6b332` frozen as Y `3a94fcd356ba18d19d58572f0bc488ee2977f657` ([PR 1827](https://github.com/egorribun/university_ecosystem/pull/1827)), run [49485509648](https://github.com/egorribun/university_ecosystem/actions/runs/49485509648) red on two flaky specs; X′ `46ba7fae235a979d602437cc1a7a5cc44291caea` frozen as Y′ `750b0f7be714a22564f6f856149b67f52c4fbd50` ([PR 1830](https://github.com/egorribun/university_ecosystem/pull/1830)), run [49667314816](https://github.com/egorribun/university_ecosystem/actions/runs/49667314816) red in the frozen-RC smoke; X″ `9c62d54b8b6415f835eba143c91443b0738f5540` frozen as Y″ `2ba25f273d85f07214a2655db09b3f03deea29fe` ([PR 1833](https://github.com/egorribun/university_ecosystem/pull/1833)), run [50013073097](https://github.com/egorribun/university_ecosystem/actions/runs/50013073097) red on flaky specs and then on an Alpine index change. Each freeze was reverted by an exact revert; details are in the [release notes](../releases/v1.0.0.md#снятые-кандидаты).

Scope. This is evidence for the release source only. It does not extend the AUD-154 or AUD-381 decisions below, which keep their own sources, and it adds no DAST evidence: the scoped DAST decision stays on `4e9246c99`. The revalidation of the 63 platform finding IDs against the final release candidate stays open (see the [findings ledger](INDEX.md#findings-ledger)). Manual device checks, deployed behavior and any later source need their own evidence.

## Scoped AUD-154 acceptance — 2026-11-29

The formal total is **512/512 (100.0%) accepted or resolved, 0 open**: **0S / 0P / 0U / 0N**.
AUD-154 is accepted on the owner-approved equivalence: two consecutive green full Core runs of the Owned Live Acceptance workflow on the unchanged protected `main` `b2d90a8bba63a70ccaade3211e7f50f6ac020bb8`. The scope is limited to the AUD-154 criterion: the sent confirmation, the Enter-sent confirmation and the read receipt in the desktop and mobile Chromium projects on the owned Compose stand behind Caddy.

- Core 1: [run 46287267579, job 141422633985](https://github.com/egorribun/university_ecosystem/actions/runs/46287267579/job/141422633985), `workflow_dispatch`, attempt 1. The Core job started at 2026-11-29T17:02:31Z and completed at 2026-11-29T17:47:12Z. `live E2E counts passed=224 skipped=8`, `live E2E skip accounting=verified count=8`, `live E2E outcome=passed exit_code=0`. [Receipt 15322057823](https://github.com/egorribun/university_ecosystem/actions/runs/46287267579/artifacts/15322057823) `core-live-receipt-b2d90a8bba63a70ccaade3211e7f50f6ac020bb8-46287267579-1`, SHA-256 `5336b3e3f3391e33c7909c5c5f3a5262af4184bc53e006952c26144095101e10`. All six AUD-154 records passed on the first attempt with retry 0: desktop and mobile × `aud154-sent-confirmation`, `aud154-enter-sent-confirmation` and `aud154-read-receipt`.
- Core 2: [run 46298706305, job 141458447863](https://github.com/egorribun/university_ecosystem/actions/runs/46298706305/job/141458447863), `workflow_dispatch`, attempt 1. The Core job started at 2026-11-29T19:03:39Z and completed at 2026-11-29T19:47:34Z. `live E2E counts passed=224 skipped=8`, `live E2E skip accounting=verified count=8`, `live E2E outcome=passed exit_code=0`. [Receipt 15326428312](https://github.com/egorribun/university_ecosystem/actions/runs/46298706305/artifacts/15326428312) `core-live-receipt-b2d90a8bba63a70ccaade3211e7f50f6ac020bb8-46298706305-1`, SHA-256 `0b01c96a64d620fb664a00fdf4453719fef6b59a78bc149e4e80d1123599475f`. All six AUD-154 records passed on the first attempt with retry 0: desktop and mobile × `aud154-sent-confirmation`, `aud154-enter-sent-confirmation` and `aud154-read-receipt`.

The two Core job starts are at least 7,200 seconds apart. No other Core run on `main` started between them, nothing was merged into `main` during the series, and each run reported only the eight approved skips.

The following AUD-381 section is a dated 2026-11-22 checkpoint; its original evidence and scope remain unchanged. This scoped decision does not imply full scan coverage, production security, general CI, deployment or release acceptance.

## Scoped AUD-381 acceptance — 2026-11-22

The formal total is **511/512 (99.8%) accepted or resolved, 1 open**:
**1S / 0P / 0U / 0N**. This update resolves only AUD-381 within its
existing ephemeral Compose criterion. AUD-154 remains open; see the
[current complement](AUDIT-2026-10-30-reconciliation.md#current-1-finding-reconciliation--2026-11-22).

The owner-dispatched [DAST run 45056164123](https://github.com/egorribun/university_ecosystem/actions/runs/45056164123) passed on
protected `main` at `4e9246c99b4d2f6cb31a6511ad7208783a509337`. The
[trusted-source job](https://github.com/egorribun/university_ecosystem/actions/runs/45056164123/job/137311756808) passed; ZAP and Nuclei
checked out that commit.

- [ZAP job](https://github.com/egorribun/university_ecosystem/actions/runs/45056164123/job/137312840507) passed evidence verification
  and the severity gate with no medium or high alerts. The sanitized
  [ZAP report](https://github.com/egorribun/university_ecosystem/actions/runs/45056164123/artifacts/14767843952) was uploaded.
- [Nuclei job](https://github.com/egorribun/university_ecosystem/actions/runs/45056164123/job/137312840552) passed with no medium,
  high or critical findings and uploaded its
  [report](https://github.com/egorribun/university_ecosystem/actions/runs/45056164123/artifacts/14768600299).

ZAP explicitly did not assert full scan coverage. The earlier blocker on
`fc92e183` remains historical evidence, not a finding waived by this run.
This decision does not establish full scanning coverage, production or
general security acceptance, a clean full Core run, or release readiness.

<a id="current-scoped-supplement--2026-11-17"></a>

## Dated scoped supplement — 2026-11-17 (510/2; superseded)

The formal total is **510/512 (99.6%) accepted or resolved, 2 open**:
**1S / 1P / 0U / 0N**. This update accepts AUD-169, AUD-188, AUD-189 and
AUD-438 for the scopes below. AUD-154 and AUD-381 remain open in the
[current 2-finding complement](AUDIT-2026-10-30-reconciliation.md#current-2-finding-reconciliation--2026-11-17).
The 506/6 checkpoint and its evidence remain dated history.

### Source and receipt

The owner-accepted ephemeral kind + Calico proof succeeded on main source
[`057ccd2cb835f82d97144e97413b185cf8bd7a03`](https://github.com/egorribun/university_ecosystem/commit/057ccd2cb835f82d97144e97413b185cf8bd7a03):
[run 43969553490](https://github.com/egorribun/university_ecosystem/actions/runs/43969553490),
[job 133657797517](https://github.com/egorribun/university_ecosystem/actions/runs/43969553490/job/133657797517),
[receipt artifact 14279491890](https://github.com/egorribun/university_ecosystem/actions/runs/43969553490/artifacts/14279491890).
The receipt binds that SHA and records a passing verdict and 40/40 passing matrix
probes. This is a test environment, not a production cluster profile or deployment.

### AUD-169 — Redis and file-processor revocation

The Redis application checks record authenticated PONG and rejection of missing or
wrong credentials, plus unrelated-label denial with controls. Both actual file-processor
replicas in `probe-a` reached Redis through the Pod IP and Service. On each replica,
an unrevoked token reached `ProcessFile` validation (`InvalidArgument`), while the
revoked token was rejected (`Unauthenticated`). This demonstrates the authentication
boundary, not a successful file-processing result. A real processor in `probe-b` was
not run; the namespace-isolation evidence remains the 40-row stand-in matrix.

### AUD-188 — JWKS refresh at the actual processors

The receipt records one JWKS rotation and successful checks on both unchanged
file-processor replicas, with no restarts. The unpublished new key was rejected;
both old and new keys passed authentication during overlap; after retirement the
old key was rejected and the new key remained accepted. Both replicas witnessed
positive JWKS responses after publication. The separately recorded application-level
stand-in checks cover additional forged-signature and algorithm negatives.

### AUD-189 — egress policy and backup fixture

The matrix records the outbox-worker public TCP/443 probe connected, while the
ws-hub, gateway and frontend public TCP/443 probes timed out as expected. It also
records the configured DNS, private-address and link-local controls. The actual
backup and restore jobs completed against the isolated HTTPS fixture and reported
`AUD189_BACKUP_RESTORE_OK`. This is NetworkPolicy evidence for the tested topology,
not proof of a real external provider or the separate MVP paired DB/S3 restore.
The broad public TCP/443 exception and its limits remain those in ADR-054.

### AUD-438 — ws-hub metrics isolation

The actual ws-hub replicas accepted authorized monitoring scrapes. The receipt
records six passing restricted HTTP scrape checks across both replicas, from an
unrelated source, a non-Prometheus monitoring source and an ingress-labelled source.
The ingress-labelled Python stand-in also reached the in-cluster health Service.
The actual ingress controller and public HTTP route were **not run**; acceptance is
limited to the owner-accepted stand-in scope, not proof of an external ingress route.

These decisions do not imply overall CI, release or deployment acceptance. This
documentation change and every later source SHA require their own checks.

<a id="current-scoped-supplement--2026-11-13"></a>

## Dated scoped supplement — 2026-11-13 (506/6; superseded)

At this dated checkpoint the formal total was **506/512 (98.8%) accepted or resolved, 6 open**:
**4S / 2P / 0U / 0N**. This update accepts only AUD-167, AUD-251, AUD-432 and AUD-484, each for
its own stated criterion, and preserves the 502/10 and earlier checkpoints as dated history. The
[then 6-finding complement](AUDIT-2026-10-30-reconciliation.md#current-6-finding-reconciliation--2026-11-13)
listed the findings open at that checkpoint.

### Sources and runs

- [Owned client-IP probe run 43390855574](https://github.com/egorribun/university_ecosystem/actions/runs/43390855574), job 131770118876, success, on main `a061735136fa4fb56805929fe716affbc952f4fc` (AUD-167).
- [AUD-373 kind SPIFFE mTLS proof run 43390833449](https://github.com/egorribun/university_ecosystem/actions/runs/43390833449), job 131770047910, success, on main `a061735136fa4fb56805929fe716affbc952f4fc` (AUD-251). The earlier green main run [43338658602](https://github.com/egorribun/university_ecosystem/actions/runs/43338658602) on `bed67acdc7f2814b70cde347f7c56dc05794413b` is also cited.
- [Focused live evidence run 43392187896](https://github.com/egorribun/university_ecosystem/actions/runs/43392187896), job 131774522746, conclusion failure, on main `a061735136fa4fb56805929fe716affbc952f4fc` (AUD-432).
- Code-scanning alerts 2995 to 3002 on `refs/heads/egorribun`, dismissed on 2026-11-12 (AUD-484).
- [Kubernetes NetworkPolicy runtime proof run 43390827781](https://github.com/egorribun/university_ecosystem/actions/runs/43390827781), job 131770029585, success, on main `a061735136fa4fb56805929fe716affbc952f4fc`. It is cited only for the Kubernetes findings that stay open below. Its receipt is artifact 14020339850.

Each run was checked with `gh` for its head SHA, job and conclusion. No overall CI, release or
deployment acceptance is implied.

### AUD-167 — two clients and forged forwarding headers through Caddy

Job 131770118876 printed, for each case through Caddy, lines of this form:

- `owned client-IP case=login allowed=60 allowed_status=422 blocked=429 other_client=422 spoofed=429,429,429 direct_untrusted=429 backend_direct_untrusted=429`
- the same fields for `case=register` (allowed=5), `case=mfa` (allowed=5) and `case=forgot` (allowed=3);
- `owned client-IP case=ws_hub allowed=120 allowed_status=401 blocked=429 other_client=401 spoofed=429,429,429 direct_untrusted=429 backend_direct_untrusted=n/a`.

It then printed `gateway windows=10 rate_limit=100 requests=201`,
`verdict backend=true ws_hub=true gateway=true deployment=not_assessed`,
`topology=unchanged cleanup=confirmed` and `outcome=passed`.

The other client was not rate-limited, while the blocked client, forged forwarding headers and
untrusted direct requests were limited (429). Forged headers therefore did not rotate buckets.
**Deployment was not assessed**: no deployment is in scope, and this is the CI Compose stand.

### AUD-251 — SPIRE agent kubelet authorization

The matrix criterion requires effective RBAC without the broad `nodes/proxy` grant, plus a real
agent SVID, mTLS success and negative controls. The evidence is:

- the AUD-373 kind job (run 43390833449, job 131770047910, success) exercises SVID issuance under the grant;
- artifact `aud373-internal-mtls-kind-diagnostics` prints, for the SPIRE agent service account,
  `agent get nodes/proxy: no`, `agent list pods across namespaces: no`,
  `agent watch pods across namespaces: no`, and `no` for list and watch of nodes;
- the kind node image is `kindest/node:v1.36.4` (pinned in `k8s/README.md`), above the 1.33
  requirement, with `KubeletFineGrainedAuthz` default-on; `k8s/spire/spire-rbac.yaml` grants only `nodes/pods get`.

This is the owner-accepted ephemeral kind + Calico environment (decision of 2026-11-12). It is
not a real target cluster profile. The kubelet feature gate is inferred from the node version,
not read from a kubelet flag dump.

### AUD-432 — SSR head, hydration and i18n

Focused run 43392187896 on main `a061735136fa4fb56805929fe716affbc952f4fc`, `workflow_dispatch`, printed:

- `ssr-hydration-i18n.live.spec.ts`: `live E2E counts passed=6`;
- `auth-login-lockout.live.spec.ts`: `passed=2`;
- `register-double-submit.live.spec.ts`: `passed=2`;
- `aud178-reset-referer-csp.live.spec.ts`: `passed=4`;
- `story-viewer-keyboard.live.spec.ts`: `passed=6`;

each followed by an AUD-313 seed receipt with `readonly_mounts=3 record=removed oneoff_containers=0 outcome=passed`.

**The run conclusion is failure only because `messenger-membership-revocation.live.spec.ts`
was flaky on mobile** (`live E2E counts passed=1 flaky=1`) and `failOnFlakyTests` is on. That spec
is not part of AUD-432, and its focused result line reads `outcome=failed`. Its seed receipt line
still reads `outcome=passed`, which is not reconciled with the focused result. The messenger
result is neither evidence for nor against AUD-432.

### AUD-484 — stale Trivy alerts

The owner decided on 2026-11-12 to dismiss the stale alerts and keep their analyses. Alerts 2995
to 3002 on `refs/heads/egorribun` are `dismissed` with reason `false positive`, dismissed between
`2026-11-12T13:07:13Z` and `13:07:22Z`. Analyses 1578186880 (`trivy-fs`) and 1578185547
(`docker-security`) still exist. Repository-wide, the only open code-scanning alert is #502
(Scorecard, `refs/heads/main`); the owner keeps it open under the go-jose/v3 exception that
expires 2027-01-10. That alert is outside this finding and was not re-verified here.

### Not accepted here

**AUD-154 stays open (S).** The owner accepted equivalence, but acceptance needs a green hosted
Owned Live Acceptance run on the exact SHA with the added read-receipt live check. The live suite
still has open failures.

**AUD-381 stays open (P).** ZAP and Nuclei must pass on the ephemeral Compose stand on main.
Nuclei passes. The ZAP job has not yet produced a verified report. The scanner exit-code
diagnostic landed in `7030be533`.

**AUD-169 stays open (S).** Run 43390827781 passed 27 of 27 probes, including Redis AUTH checks.
Its receipt's `not_run` list keeps the finding open: the file-processor process cannot reach
serving state in kind (it requires Temporal and NATS at startup), so the revoked and unrevoked
token pair through the file-processor was not run. The Redis checks use a stand-in pod with
file-processor labels.

**AUD-188 stays open (S).** The JWKS checks in the same run are performed by a stand-in consumer
"without the refresher". Process JWKS refresh, gRPC ProcessFile acceptance and per-replica key
refresh without restart are not run.

**AUD-189 stays open (P).** Backend public TCP/443 is proven allowed. Not run: link-local TCP/443
(no link-local listener in kind) and the backup public TCP/443 allowance (backup is disabled in
the staging values, so its policy is not rendered). The ADR-054 2026-11-13 notifications-worker and
outbox-worker addenda are not in this run: outbox-worker public TCP/443 is denied here, and the
Helm exception is unchanged.

**AUD-438 stays open (S).** The probes are TCP-level. Prometheus reaches the metrics listener on
9108 and a non-Prometheus monitoring pod is denied, but no HTTP `GET /metrics` is performed, and
the public-ingress probe targets the WebSocket port 8081, not the metrics listener.

<a id="current-scoped-supplement--2026-11-12"></a>

## Dated scoped supplement — 2026-11-12 (superseded)

At this dated checkpoint the formal total was **502/512 (98.0%) accepted or resolved, 10 open**:
**4S / 6P / 0U / 0N**. That update accepted only AUD-313, AUD-321, AUD-322, AUD-346,
AUD-347, AUD-375, AUD-378 and AUD-483 and preserves the prior 494/18, 490/22, 486/26,
485/27, 484/28, 478/34 and 476/36 checkpoints as dated history. The
[current 10-finding complement](AUDIT-2026-10-30-reconciliation.md#current-10-finding-reconciliation--2026-11-12)
lists the open findings.

### Sources and runs

PR #1380 merged normally as main `eb853a37cca3a614a32c8ee598f7cf6f3d10e0ec`, tree
`f3a3562040a64a9697ad1db812483f2f318321c8`. Three hosted runs checked out that commit:

- [CI - Matrix Expansion push run 43118478638](https://github.com/egorribun/university_ecosystem/actions/runs/43118478638), which completed with success;
- [SBOM run 43118478552](https://github.com/egorribun/university_ecosystem/actions/runs/43118478552);
- [Nightly Full Quality Gate run 43118509422](https://github.com/egorribun/university_ecosystem/actions/runs/43118509422), started by `repository_dispatch`.

PR #1382 then merged as main `81ee9ce6c64bd36fa9b0f48a6093bedf48611f7f`, tree
`4b8df8c90053aa5fef39ea68afe55382fc6f249c`. It changes only
`.github/workflows/generate-openapi.yml`, `quality/ci-check-catalog.json` and
`tests/test_generate_openapi_workflow.py`, none of which the evidence below cites.
[Focused live evidence run 43133299999](https://github.com/egorribun/university_ecosystem/actions/runs/43133299999)
ran on that commit by `workflow_dispatch`.

Two of these runs are not accepted as a whole. The nightly run was still executing
mutation shards when this supplement was written; ADR-047 keeps mutation outside the MVP
gate. Some mutation shards had failed, and the WebKit and mobile WebKit browser jobs were
cancelled about 43 minutes into their test step. The focused run concluded with failure
because one of its six specs failed (AUD-432 below). Only the named jobs are evidence. Each
was checked for its own conclusion, commit and, where one exists, artifact digest.

### AUD-313 — seeding needs the mounted owner record and keeps the administrator password

[Focused live spec evidence job 130902432311](https://github.com/egorribun/university_ecosystem/actions/runs/43133299999/job/130902432311)
started one owned Core stand from `81ee9ce6c` and reseeded it before each of six specs.
Every seed ran the three seed scripts. Each script prints
`AUD-313 seed target verified for ue-live-…: owner record is one exact read-only mount`
only after it finds the owner record as exactly one read-only mount. All six receipts read
`readonly_mounts=3 record=removed oneoff_containers=0 outcome=passed`, so after each seed
the record file and the one-off seed containers were gone.

The first seed created the administrator. The five reseeds printed
`Admin admin@university.dev already exists`. `scripts/seed_admin_data.py` (blob
`245136aa6d99`) prints that line only after it has verified the stored hash against the
stand's password and left the hash unchanged; a mismatch raises instead of rewriting.

The owner accepted the unsigned host-mounted record on 2026-11-04, and its origin still
relies on the authorized launcher. The receipt for the failed hydration spec also passed,
so the job's failure does not come from seeding. This is a CI Compose stand, not a
deployment.

### AUD-321 — both rate-limit cases execute and assert

[Chromium shard 4/4 job 130860633359](https://github.com/egorribun/university_ecosystem/actions/runs/43118509422/job/130860633359)
of the nightly run executed `frontend/tests/e2e/rate-limit-ux.spec.ts`, whose blob
`7e8c154ec902` equals the reviewed snapshot. Its report artifact
`playwright-report-chromium-shard-4-of-4`
([13900293080](https://github.com/egorribun/university_ecosystem/actions/runs/43118509422/artifacts/13900293080),
`sha256:d861fc3281b641079a3ee2ddea47aa6469a6c46af6999448bbda270da8d719c5`) was downloaded
and read. Both named cases passed on their first attempt:

- `a persistent 429 shows a load error and manual retry recovers`, with the routed 429
  responses in its captured output;
- `retries a 429 after Retry-After and renders the successful response`, whose
  `retry-after-timing` attachment records `retryAfterSeconds` 3, a monotonic delay of
  3002.9 ms and statuses `[429, 200]`.

The shard reports 30 passed and 22 skipped, with none failed or flaky; the skips belong to
other specs. The spec routes the 429 responses itself, so this is not a live-backend
rate-limit test.

### AUD-322 — event CRUD and the five resilience cases run instead of skipping

[Load and chaos resilience job 130852633406](https://github.com/egorribun/university_ecosystem/actions/runs/43118509422/job/130852633406)
ran the five named cases against the owned Compose stack on `eb853a37c`, and each printed
PASSED: `test_nats_outage_outbox_durability`, `test_valkey_outage_idempotency_fail_open`,
`test_valkey_redis_down_resilience`, `test_ws_hub_down_gateway_proxy_fallback` and
`test_nats_down_outbox_queue_resilience`. The suite total is 11 passed and 2 skipped; the
two skips are the S3 cases that AUD-347 runs in its own job. The validator then printed
`AUD-322: all five named resilience cases passed; no chaos case was skipped`. The JUnit
artifact is `nightly-chaos-resilience-eb853a37cca3a614a32c8ee598f7cf6f3d10e0ec-43118509422-1`
([13900257034](https://github.com/egorribun/university_ecosystem/actions/runs/43118509422/artifacts/13900257034),
`sha256:8fae63e060b47d004440897aeea4352f97c38bcb7a960c7a66841b11282cd0dc`).

For the integration half of the finding,
[backend integration job 130854540526](https://github.com/egorribun/university_ecosystem/actions/runs/43118478638/job/130854540526)
of the push run printed
`tests/integration/test_full_stack_flow.py::test_events_crud_flow PASSED`.

The finding is about silent skips. It does not establish live SpiceDB authorization.

### AUD-346 — the chaos job injects a fault and checks recovery

[Chaos Loadtest Orchestrator job 130852632453](https://github.com/egorribun/university_ecosystem/actions/runs/43118509422/job/130852632453)
ran the owner-authorized live proof with Chaos Mesh on a disposable Kind cluster. After
three dry-run configuration checks, the live pass recorded:

- `Chaos Mesh confirmed successful injection for every run-owned fault`;
- `Causal fault-impact assertion passed: Chaos Mesh reported injection and 1220/1220 under-fault requests failed`;
- `Recovery verification load test: 145 requests, 100.00% success rate`, then
  `Recovery availability assertion passed`;
- an `AUD346_SUCCESS_RECEIPT` whose cleanup block lists one deleted fault UID with
  `uid_preconditioned_delete_verified` true;
- `AUD-346 live fault and recovery assertions passed for run 1f3017914073`.

The runner's summary also prints `Data loss: NOT VERIFIED`. That field is not part of
this finding. The original criterion, in the matrix row below, is that the job must send
target traffic, inject a fault and validate recovery instead of exiting 0 on a dry run.
Data durability under this fault is not claimed. The receipt exists only in the job log,
which GitHub keeps for a limited time; no artifact holds it.

### AUD-347 — the S3 chaos cases execute

[Chaos Engineering (ToxiProxy) job 130852632573](https://github.com/egorribun/university_ecosystem/actions/runs/43118509422/job/130852632573)
printed PASSED once each for `test_s3_no_such_bucket_error_is_propagated` and
`test_s3_outage_blocks_avatar_upload_and_preserves_state`, then
`AUD-347: both named S3 chaos cases passed without skips`. The suite total is 8 passed and
6 skipped; the six skips are other cases. The JUnit artifact is
`nightly-s3-chaos-eb853a37cca3a614a32c8ee598f7cf6f3d10e0ec-43118509422-1`
([13900725326](https://github.com/egorribun/university_ecosystem/actions/runs/43118509422/artifacts/13900725326),
`sha256:792f427c51d5d5667cd69c29aaf45a246ef50d0dc8a5920fe3cae95d678ee211`).

### AUD-375 — service-worker replay cases

[Chromium shard 1/4 job 130854997954](https://github.com/egorribun/university_ecosystem/actions/runs/43118509422/job/130854997954)
ran `node scripts/aud375-evidence.mjs`, which executed both cases of
`frontend/tests/e2e/audit375-service-worker.spec.ts` in Chromium:

- `forwards the cookie proof and deletes a terminal 403 while two active workers contend`;
- `an abandoned worker's lease blocks its successor until forced expiry, then the successor drains the row`.

Artifact `aud375-evidence-eb853a37cca3a614a32c8ee598f7cf6f3d10e0ec-43118509422-1`
([13899149469](https://github.com/egorribun/university_ecosystem/actions/runs/43118509422/artifacts/13899149469),
`sha256:8096af918306bb26c788f891715759f42e4e1389a3a5ff769da5755f0942998d`) was downloaded.
Its `receipt.json` has status `passed` and both cases at retry 0. It records commit
`eb853a37c` and tree `f3a3562040a6` with a clean tracked tree before and after the run.
Its blob bindings include the spec `c93471065383` and `frontend/src/sw/offline.ts`
`13205676d3ee`. The criterion names Chromium; other browsers are not covered.

### AUD-378 — the provenance check verifies the artifact

In the push run on `eb853a37c`,
[SLSA Provenance Dry-Run job 130864591290](https://github.com/egorribun/university_ecosystem/actions/runs/43118478638/job/130864591290)
printed `Frontend artifact provenance verified` for `artifact_id=13901020661`,
`sha256=e3004077fdaaddefbab87f8c996dfdcb3fb4acbfaea974583c875aafbfe05c54`,
`source_sha=eb853a37cca3a614a32c8ee598f7cf6f3d10e0ec`, `run_id=43118478638` and `attempt=1`. The GitHub API reports the same
digest for the `frontend-dist` artifact 13901020661 of that run.
[Frontend Dist Attestation job 130864537451](https://github.com/egorribun/university_ecosystem/actions/runs/43118478638/job/130864537451)
and [CI Success job 130868743197](https://github.com/egorribun/university_ecosystem/actions/runs/43118478638/job/130868743197) also passed.

The verifier `scripts/quality/verify_frontend_dist_provenance.py` is blob `463ab49eb16f`.
`tests/test_frontend_dist_provenance_cardinality.py` (blob `5d8d64e83854`) holds the
regression that accepts a prior-run result only beside the current one and the control that
rejects ambiguous duplicates. This verifies one frontend archive against its own run. It is
not a release attestation.

### AUD-483 — Go OSV scan scope and alert reconciliation

[Go SBOM (osv-scanner) job 130852524318](https://github.com/egorribun/university_ecosystem/actions/runs/43118478552/job/130852524318)
scanned the eight tracked `services/**/go.mod` manifests on `eb853a37c`: gateway, uni-cli,
file-processor, ws-hub, the three shared packages and caddy. It then printed
`Verified Go builder stdlib inventory: 1.26.11`, a check against the builder version.

The run's code-scanning analysis 2147931821 has three results. They are alerts 3780, 3781
and 3782: GHSA-4w3g-jfj2-cw2q, GHSA-mgcc-cww5-fp2q and GHSA-vvm8-gf78-28g4 in
`github.com/go-jose/go-jose/v3` 3.0.5 of `services/caddy/go.mod`. The owner dismissed
each as won't fix on 2026-11-10 under the bounded ADR-047 exception, which ends on
2027-01-10. The osv-scanner inventory is now 0 open, 359 fixed and 53 dismissed alerts,
against the 75 open alerts the finding reported.

Two manifests sit outside the workflow's `services/**/go.mod` selector. The root `go.mod`
has no `require` entry. All eight `require` entries of `gen/go/go.mod` appear with the same
versions in the scanned `services/file-processor/go.mod`.

The matrix row asks for a run bound to tree `20d4a080aeb0`. No commit has that tree; it
was an uncommitted audit snapshot. This acceptance uses the exact main commit instead.
The `sbom.yml` blob is `d16639237ec7`; against the snapshot blob `70c1828f464d` the only
change is the Go 1.26.10 to 1.26.11 bump.

### Not accepted here

**AUD-432 stays open (P).** Three of its four parts now have current evidence:

- `auth-login-lockout.live.spec.ts` passed alone on desktop and mobile in the focused job
  on `81ee9ce6c` (`live E2E counts passed=2`);
- `register-double-submit.live.spec.ts` passed the same way (`passed=2`);
- the production SSR suite (`playwright.ssr.config.ts`, `PRODUCTION_SERVER_E2E=true`)
  passed 7 of 7 in chromium shard 1/4 job 130854997954 on `eb853a37c`: `/login` and
  `/register` in both locales, the wrong-locale negative and two CSP cases.

The fourth part fails. `ssr-hydration-i18n.live.spec.ts` reported `passed=2 failed=4` in
the focused job. The public-route case passed on both projects; the Russian and English
dashboard cases failed on both. On desktop the document title is not the localized
Activity title after a full load of `/activity` hydrates (spec line 420). On mobile the
News page shows no visible `/activity` link (spec line 396). The spec has not passed in a
focused run since it joined that workflow on 2026-11-10. Whether each failure is a product
defect or a spec defect is not yet determined.

**AUD-484 stays open (P).** The scans are clean, but the stale alerts are still open:

- All eleven Trivy analyses on `eb853a37c` report 0 results, and so do the eleven on
  `81ee9ce6c`. The default branch has no open Trivy alert (303 fixed, 3 dismissed).
- Dependabot has no open alert (318 fixed, 11 dismissed), so no advisory is left to
  compare with the lock files.
- Alerts 2995 to 3002 never existed on main. Each is still open on `refs/heads/egorribun`
  at commit `edebe057f`, from analyses 1578186880 (category `trivy-fs`) and 1578185547
  (category `docker-security`) of 2026-08-05. Later uploads for that ref use other
  categories, so nothing supersedes those two.
- The packages they name are fixed in the lock file: `uv.lock` on `eb853a37c` has
  aiohttp 3.14.4 and cryptography 50.0.2.

| Alerts | Advisory | Package | Fixed in | Locked |
| --- | --- | --- | --- | --- |
| 2995, 2999 | CVE-2026-69244 | aiohttp | 3.14.3 | 3.14.4 |
| 2996, 3000 | CVE-2026-59881 | aiohttp | 3.14.2 | 3.14.4 |
| 2997, 3001 | CVE-2026-69243 | aiohttp | 3.14.2 | 3.14.4 |
| 2998, 3002 | CVE-2026-69247 | cryptography | 50.0.0 | 50.0.2 |

The finding is that stale open alerts do not reflect the lock files, and these eight are
still open. Closing them means changing GitHub alert state, by deleting the two superseded
analyses or dismissing the alerts. That is the owner's decision and has not been made.

AUD-154, AUD-167, AUD-169, AUD-188, AUD-189, AUD-251, AUD-381 and AUD-438 are unchanged.

---

## Exact-source CI review — 2026-11-11 (preparation only)

At this dated review the formal audit total remained **494/512 (96.5%) accepted or resolved, 18 open**,
**9S / 9P / 0U / 0N**. The review added no acceptance and is superseded by the
[2026-11-13 supplement](#current-scoped-supplement--2026-11-13) above. The previously held
497/512 proposal was never published and is not the current formal count.
Historical finding evidence and current hosted checks are separate decisions.

### Current hosted provenance

The reviewed source is `307cfb7a4ea2ca53543fc7a191282e26e9390668`,
the tested PR merge is `3ca365f071438a5dba2c9b3e9d65dea06f3ba71c`,
and the main/base source is `16bce8a44da0b8a88e5c4d78d83ff04a2ac0f253`.
[CI - Matrix Expansion run 43018326180](https://github.com/egorribun/university_ecosystem/actions/runs/43018326180)
completed successfully. The reviewed 78 required context/app pairs contain
**77 success and one neutral: Checkov, app 57789**. This is not 78 successful
checks. The complete terminal inventory is **147 checks: 121 success,
24 non-required skipped and two neutral**. No missing/pending/failed required
pair is present in the reviewed snapshot. The active main ruleset 8335285,
blocking CodeQL, hooks and quality floors are unchanged.

Named successful jobs:

- [CI Success (130529202005)](https://github.com/egorribun/university_ecosystem/actions/runs/43018326180/job/130529202005).
- [Coverage & Quality Policy Gate (130528318807)](https://github.com/egorribun/university_ecosystem/actions/runs/43018326180/job/130528318807).
- [SLSA Provenance Dry-Run (130523728850)](https://github.com/egorribun/university_ecosystem/actions/runs/43018326180/job/130523728850).
- [Frontend Tests / Bundle Analysis (130519220454)](https://github.com/egorribun/university_ecosystem/actions/runs/43018326180/job/130519220454).
- [Semgrep SAST (130517119477)](https://github.com/egorribun/university_ecosystem/actions/runs/43018326180/job/130517119477).
- [live-realtime-visual / Full-stand realtime and visual E2E (130514932852)](https://github.com/egorribun/university_ecosystem/actions/runs/43018326180/job/130514932852).
- [Owned live Core acceptance (pull_request) (130514929376)](https://github.com/egorribun/university_ecosystem/actions/runs/43018325754/job/130514929376).

Core reports 52 passed and two skipped, plus NATS success; it is not the full
nightly suite. Full-stand realtime reports 16 passed, zero skipped, and visual
reports 24 passed. These focused selections do not establish the named AUD-321
or AUD-375 acceptance cases. Artifact identities, upload digests and job/source
metadata were checked. Core/realtime/visual/bundle ZIP payloads were not
independently inspected; the AUD-154 ZIP below was inspected. Backend results
report 31,389 passed and 441 skipped across 31,830 nodes, not 31,830 passes.

- `core-live-receipt-3ca365f071438a5dba2c9b3e9d65dea06f3ba71c-43018325754-1`: artifact [13855230815](https://github.com/egorribun/university_ecosystem/actions/runs/43018325754/artifacts/13855230815), digest `sha256:0dc339fdae9390447e6d73fc78ee73813d1c3fd7e42bb70cd147255b2e3ff2f6`.
- `bundle-report`: artifact [13854811259](https://github.com/egorribun/university_ecosystem/actions/runs/43018326180/artifacts/13854811259), digest `sha256:d946b944ffe698e3ecddfcc7caf74e48e9070ea67ac49d0f3e12fcace2530e94`.
- `full-stand-visual-3ca365f071438a5dba2c9b3e9d65dea06f3ba71c-43018326180-1`: artifact [13854119993](https://github.com/egorribun/university_ecosystem/actions/runs/43018326180/artifacts/13854119993), digest `sha256:961b335b844153eb1e8381c9d6fdb2c21e49a4627a0d43fc83a92a863c13cc50`.
- `full-stand-realtime-3ca365f071438a5dba2c9b3e9d65dea06f3ba71c-43018326180-1`: artifact [13854059837](https://github.com/egorribun/university_ecosystem/actions/runs/43018326180/artifacts/13854059837), digest `sha256:59f303e9791f86a267bf89bb6216bb57403bb118ef367c61c9c3ff7cd593e382`.

A later documentation commit requires its own checks. This preparation is not
merge, release, deployment or universal UI acceptance.

### AUD-154 current named-case progress, not original-criterion acceptance

[AUD-154 artifact 13855262219](https://github.com/egorribun/university_ecosystem/actions/runs/43018326180/artifacts/13855262219)
was downloaded and its ZIP SHA-256 verified as
`986f6341aeead3cd1dc1724772b308bfd6d64d5cba249e52a7314cc865b9506c`.
Its JSON payload is bound to tested merge
`3ca365f071438a5dba2c9b3e9d65dea06f3ba71c`, tree
`a101f72d8961ffe25cece2f4dba562fce81fd9ae`, run 43018326180, attempt 1.
All eight source/test binding blobs and SHA-256 values match the reviewed source.
Desktop and mobile each passed the named case
`a message is delivered, edited, and tombstoned in the other authenticated session`,
with retry 0 and no skips. The source verifies the exact successful message POST
response and the scoped Sent/Read indicator assertion chain.

The receipt's `accepted=true` accepts only `current-live-delivery-case-only`.
It explicitly records `original_criterion_satisfied=false`. Its historical title
`shows delivery confirmation after message is sent` names the pre-repair case.
The repaired final pre-deletion title was
`shows sent confirmation after the server accepts the message`; neither
historical case was executed by this current named-case receipt. AUD-154
remains S; its original criterion and the formal 494/512 total are unchanged.
This payload review does not imply inspection of other current CI ZIP payloads.

### Historical candidates, not new closures

The following historical portability review was completed at e3fe278e, before
307cfb7a. Since then `scripts/live_stand.py`, the realtime workflow and frontend
reporting/package/configuration surfaces changed for named-receipt retention.
Historical blob equality and the 109 local seed/guard passes below remain dated
e3fe278e evidence, not newly executed 307cfb7a runtime proof. The complete
existing criterion rows below remain operative; none is narrowed
by the current green result. Historical evidence dates remain historical, not
new runtime executions on e3fe278e.

- **AUD-313 remains P; stronger historical candidate.** Independently fetched
  [Focused live spec evidence job 129844573103](https://github.com/egorribun/university_ecosystem/runs/129844573103)
  logs bind the 2026-11-10 execution to tested merge
  `69788e54164ebebb74f78626574cd19f5965f814`. Five actual receipt lines report
  `readonly_mounts=3`, `record=removed`, `oneoff_containers=0` and `outcome=passed`.
  Direct historical file reads verify unchanged launcher, administrator seeder,
  authorization seeder and administrator tests through e3fe278e. The seed-target
  change adds fail-closed query-option rejection; the focused workflow adds one
  SSR spec without changing the receipt logic. The earlier local seed/guard modules
  passed 109 tests at e3fe278e, including gate rejection and administrator preservation controls.
  These are local tests, not new live historical-stand executions. The broader
  application, seed-demo and fixture trees have changed; complete runtime
  portability has not been established. Keep the mounted-seed/cleanup and
  administrator-password requirements together rather than treating generic CI
  as a replacement for their source-bound proof.
- **AUD-322 remains P.** Independently fetched
  [Load and chaos resilience job 129861480435](https://github.com/egorribun/university_ecosystem/actions/runs/42825460025/job/129861480435)
  binds its 2026-11-10 execution to main source
  `bcee023a81d775d96a01684f594bc0d7a0ebb2f7`. All five named resilience cases pass.
  Downloaded artifact 13770480193 contains `chaos-resilience.xml`; its ZIP
  SHA-256 is `b6555b7b2b46f8e85daf28a26e9b10d4599f60efb9709dcdb861b6ead8290742`,
  matching the retained digest. Offline inspection and the current validator
  confirm five named passes with no failures/errors/skips; the complete suite
  is 11 passed, two separate S3 skips. Workflow, CRUD test, resilience test,
  identity helper and validator match e3fe278e. However chat repository,
  application/fixture code and Go build images changed. Full runtime portability
  and exact-current configured execution are not established; complete prior
  event-CRUD runtime proof has not been independently located. No closure.
- **AUD-347 remains S.** Independently fetched
  [Chaos Engineering (ToxiProxy) job 129255089864](https://github.com/egorribun/university_ecosystem/actions/runs/42629302615/job/129255089864)
  binds its 2026-11-09 execution to main source
  `248d4ec11b5ed0349e530870bb5638a4595c35be`. Downloaded artifact 13686929990
  contains `chaos-s3.xml`; its ZIP SHA-256 is
  `e177a25f18417104acc762e180b92d921dfc27008bdb027f73e108111febebe7`.
  Offline inspection and the current validator confirm
  `test_s3_no_such_bucket_error_is_propagated` and
  `test_s3_outage_blocks_avatar_upload_and_preserves_state` exactly once each,
  without skips/failures/errors. The full suite is eight passed and six other
  skipped cases, not fourteen passes. Workflow, MinIO test and validator match
  e3fe278e. Broader application and fixture code changed, including S3 fixture
  readiness and health-cache isolation; complete runtime portability is not
  established. The source-bound/main/nightly acceptance requirement remains
  open despite strong historical proof of the original environment-variable fix.

The five AUD-322 named cases retained for receipt matching are
`test_nats_outage_outbox_durability`,
`test_valkey_outage_idempotency_fail_open`,
`test_valkey_redis_down_resilience`,
`test_ws_hub_down_gateway_proxy_fallback` and
`test_nats_down_outbox_queue_resilience`.

### Other open boundaries

- AUD-321 remains S. The historical main-source Chromium proof from run
  42979401251/job 130391093912 includes both named cases and the retry timing
  attachment, but it is not exact-current named-case execution or a complete
  tracked-source preflight. Historical source is 16bce8a44da0, not 307cfb7a.
- AUD-375 remains S. Generic visual passes are not the named service-worker
  acceptance proof.
- AUD-346 remains S. Historical injection/degradation/cleanup/recovery evidence
  explicitly states `Data loss: NOT VERIFIED`. Correction of 2026-11-12: this bullet
  first said the original criterion was not located. It is the AUD-346 row of the
  matrix below, which requires target traffic, fault injection and recovery
  validation and does not name data loss.
- AUD-378 remains S. A successful historical push or current PR SLSA dry-run
  is not the final reviewed-source push artifact criterion.
- AUD-483 and AUD-484 remain P. Denied alert endpoints were not retried;
  current alert reconciliation remains unavailable.
- The remaining complement and all original requirements are unchanged in the
  [18-finding complement of that date](AUDIT-2026-10-30-reconciliation.md#current-18-finding-reconciliation--2026-11-09).

ZAP source preparation and the exact owner-approved image identity were
published before the tests-only e3fe278e repair. An actual authorized-target
scan, pinned-container runtime and GitHub SARIF ingestion acceptance have not
been established. Green source checks are not completion of those runtime steps.

The current inventory remains **524 dispositions / 242 baseline identities /
27 Gitleaks fingerprints / 15 Semgrep rows**. Approved Go/ZAP identities,
expiry values and historical authorized one-to-one rebinds are preserved.
At 307cfb7a, two exact owner-authorized facade/package companion identities
were rebound one-to-one; all other disposition records and all approval metadata
remain unchanged. The inventory count did not increase.
This review changes no policy, threshold, scanner disposition or baseline.

---

<a id="current-scoped-supplement--2026-11-09"></a>

## Dated 494/18 scoped supplement — 2026-11-09 (superseded)

At this dated checkpoint the total was **494/512 (96.5%) accepted or resolved, 18 open**:
**9S / 9P / 0U / 0N**. That update accepted only AUD-164, AUD-178, AUD-454 and
AUD-501 and preserved the prior 490/22, 486/26, 485/27, 484/28, 478/34 and 476/36
checkpoints as dated history.

All four rest on one CI generation of PR #1372: source HEAD `7dfa8f5cf`, tested merge
`358af13ed`, [CI - Matrix Expansion run 42685565861](https://github.com/egorribun/university_ecosystem/actions/runs/42685565861). The two live jobs
below are not required checks; they are finding evidence.

Running these specs on a real stand for the first time found four product defects,
fixed in the same PR before this evidence: chat attachments other than PDF, SVG and
images got 415 because the backend image lacked libmagic; the gateway answered 401 to
anonymous CSP reports; a removed chat member saw the cached group, its history and the
send box after a reload; and Caddy sent `Referrer-Policy` twice.

### AUD-164 — distinct client buckets behind the gateway

The [owned client-IP probe job 129391330272](https://github.com/egorribun/university_ecosystem/actions/runs/42685565467/job/129391330272) ran
`scripts/owned_client_ip_cli.py` once on an owned Core stand. Under the lifecycle lock it
verified the signed owner, Docker daemon and Compose resources, created one no-mount probe
container from the backend image and derived its input from inspected records. For login,
register, MFA and forgot-password it printed the full allowance, then 429 for that client,
the ordinary status for a second client, 429 for each of `X-Forwarded-For`, `X-Real-IP` and
`Forwarded` spoofs, and 429 for direct untrusted and direct-backend requests. It ended with
`verdict backend=true ws_hub=true`, `topology=unchanged cleanup=confirmed` and
`outcome=passed`, bound to the tested merge. The probe reports `gateway=not_assessed`: the
gateway's own limiter is AUD-167, which stays open. It is not deployment evidence.

### AUD-178 — reset tokens stay out of Referer, CSP reports and logs

The [focused live evidence job 129391322515](https://github.com/egorribun/university_ecosystem/actions/runs/42685565183/job/129391322515) ran
`aud178-reset-referer-csp.live.spec.ts` alone through the owned Caddy and SSR stand, on
desktop and mobile, with synthetic query and path tokens before hydration: `live E2E counts
passed=4`, then `live Caddy access-log redaction=verified projects=2 reset_cases=4`. That
verifier requires exactly one correlated, redacted 302 row per case. A local stand result
would not attest a production deployment, and this is not one.

### AUD-454 — a removed participant gets no further frames

The same job ran `messenger-membership-revocation.live.spec.ts` alone: `passed=2` on desktop
and mobile. After the owner removes a member, the removed member's open sockets receive the
room revocation notice and no later message, a reload cannot rejoin, REST reads and sends are
denied, and the remaining members still receive messages. The six borrowed-session PostgreSQL
cases pass in the integration job of the same run. This is a Compose stand; it does not prove
a production rollout.

### AUD-501 — hidden-tab pause

The same job ran `story-viewer-keyboard.live.spec.ts` alone: `passed=6`, every case on
desktop and mobile, including the clock-controlled hidden-tab case and its hidden-visibility
negative control.

### Not accepted here

AUD-432 still needs the production SSR suite (`PRODUCTION_SERVER_E2E=true`); its lockout and
double-submit specs passed in the same job.

---

<a id="dated-490-22-scoped-supplement--2026-11-09"></a>

## Dated 490/22 scoped supplement — 2026-11-09 (superseded)

At this dated checkpoint the total was **490/512 (95.7%) accepted or resolved, 22 open**:
**13S / 9P / 0U / 0N**. That update accepted only AUD-360, AUD-373, AUD-428 and
AUD-429 and preserved the prior 486/26, 485/27, 484/28, 478/34 and 476/36
checkpoints as dated history.

All four rest on one CI generation: source HEAD `a4233009c`, tested merge
`5f7f0af0e`, [CI - Matrix Expansion run 42611712235](https://github.com/egorribun/university_ecosystem/actions/runs/42611712235).
The later documentation commit that records them needs its own hooks and
required checks; it changes no source, test or workflow file.

### AUD-429 — realtime and visual E2E run in CI

The [live-realtime-visual job 129141507497](https://github.com/egorribun/university_ecosystem/actions/runs/42611712235/job/129141507497) started the full stand
and printed exactly `live E2E counts passed=16` and
`live E2E outcome=passed exit_code=0`, with no flaky, skipped or retried case,
then passed all 24 authenticated matrix captures (en, ru; light, dark;
390 and 1440 px) with axe-core. The runner labels this focused selection
`diagnostic_only=true`, so it is criterion evidence for AUD-429 and not the
full live suite; that suite runs on `main` and remains separate evidence.

The next CI generation, on documentation commit `c2738105`, reported
`passed=15 flaky=1` in [job 129159789633](https://github.com/egorribun/university_ecosystem/actions/runs/42617164190/job/129159789633),
and the gate failed it as designed. The retained diagnostic shows the receiver
socket in the closing state at the `old-close-wait` stage after the 15-second
default wait, with no failed product assertion: offline, the browser reports the
close only when its handshake gives up. The later test-only commit raises that wait
to 65 seconds in `messenger-realtime.live.spec.ts` and `messenger-reconnect.live.spec.ts`,
matching `messenger-reconnect-ordering.live.spec.ts`. The live-realtime-visual job
is a required check, so the merged source must still pass it with exactly 16 passes.

### AUD-373 — backend SPIFFE transport

The owner accepted [ADR-052](../adr/ADR-052-backend-spiffe-transport.md) on
2026-11-09. The [hosted kind proof job 129141503715](https://github.com/egorribun/university_ecosystem/actions/runs/42611712046/job/129141503715) printed
`PASS` for a-gateway-to-backend-mtls-hop, b-no-svid-tls-client-rejected,
c-plaintext-http-rejected and d-backend-logs-gateway-peer-spiffe-id, then
`RESULT=PASS`.

Limit on case B: the client observed `NO_SVID_TLS=ERROR` at `READ_ALERT` with
event `EOF`, not a delivered `TLSV13_ALERT_CERTIFICATE_REQUIRED` alert. The
rejection diagnostic is the server's: artifact
`aud373-internal-mtls-kind-diagnostics` records
`SERVER_REJECTION_EVIDENCE=VALID`, `SERVER_REJECTION_EVENT=MISSING_CLIENT_CERTIFICATE`
and `SERVER_REJECTION_MATCHES=1`, correlated by the collector to the same probe
on an unchanged workload. This is the source-bound rule in
`scripts/kind/mtls_rejection_evidence.py`, and it replaces the 1f result below,
where the same client fields were counted as unmet. It is a kind proof, not
production deployment evidence; the chart defaults internal mTLS off and
production rendering requires it.

Limit on scope: this acceptance covers the Helm chart, the finding's original
target. MVP v1.0.0 runs on Docker Compose, where the gateway calls the backend
over plaintext HTTP. The owner accepted that risk in
[ADR-054](../adr/ADR-054-mvp-docker-compose-deployment-target.md), which records
the network facts.

### AUD-360 — tenant ownership of rows

The [PostgreSQL integration job 129143361594](https://github.com/egorribun/university_ecosystem/actions/runs/42611712235/job/129143361594) ran
`tests/integration/test_aud277_360_450_tenant_rls_postgres.py` with
45 passed cases and no skip or failure. They include NULL-row
invisibility, `NewsService` and notification producers, the bypass scheduler,
the MFA reset, administrator creation, weekly cleanup and schedule parent
ownership, with cross-tenant and NULL negative controls.

A source review of writers to the tenant-owned tables (chats, events, groups,
messages, news, notifications, schedule, stories, users) found that request
paths run under the tenant middleware context, and that the non-request
producers that create rows set ownership explicitly: the MFA reset, the
administrator CLI and the reminder scheduler. Outbox redelivery creates no new
tenant-owned row, and the dead-letter tables have no tenant column. The review is
a reading of this tree, not a generated inventory. The criterion is the single
configured MVP tenant; multi-tenant operation is not established.

### AUD-428 — test blocks that check no result

`scripts/quality/test_block_census.py` scans Python and Go test blocks, has
assertion-free negative controls in `tests/test_test_block_census.py`, and reports
`files=1516 blocks=17345 resultless=0 allowlisted=0 unlisted=0 stale=0 errors=0` in a local run on this tree. Its reviewed allowlist is empty, and
`test_repository_has_no_unreviewed_resultless_test_block` in the backend test
suite fails on any new resultless block, so the census is enforced rather than
recorded. `frontend/src/test/testAssertionCensus.ts` rejects assertion-shaped
no-ops and `expect` calls without matchers, with negative controls. The census is
a static classifier: it shows that a block checks a result, not that the check
is sufficient.

---

<a id="dated-486-26-scoped-supplement--2026-11-09"></a>

## Dated 486/26 scoped supplement — 2026-11-09 (superseded)

At this dated checkpoint the total was **486/512 (94.9%) accepted or resolved, 26 open**:
**14S / 12P / 0U / 0N**. That update accepted only AUD-226 and preserved the
prior 485/27, 484/28, 478/34 and 476/36 checkpoints as dated history.

### AUD-226 — strict coverage for current tracked migrations

The original criterion is: “Tier-0 миграции (`alembic/versions/**`) выпадают
из требования 100% покрытия”. Acceptance is limited to including every
current tracked Python migration in the strict Tier 0 gate and establishing
100% line, statement, branch and function coverage. The remaining action in
the matrix below required a valid merged manifest after the Python and
PostgreSQL migration coverage producers ran.

[CI - Matrix Expansion run 42552001684](https://github.com/egorribun/university_ecosystem/actions/runs/42552001684),
attempt 1, tested synthetic PR merge `9be180ef`, not branch HEAD
`3ac5c590`. Both Git commit objects name the identical complete tree
`ccfccba6`; the two untruncated recursive inventories have 6,242 entries
and identical path, type, mode and object identities. The criterion,
source, test and policy bindings were checked against that tree.

The [Coverage & Quality Policy Gate job 128957742475](https://github.com/egorribun/university_ecosystem/actions/runs/42552001684/job/128957742475)
validated the schema-v3 merged manifest with the expected source HEAD,
tested merge, base, repository, workflow, run and attempt identities.
Its [canonical quality artifact 13647235515](https://github.com/egorribun/university_ecosystem/actions/runs/42552001684/artifacts/13647235515)
has ZIP SHA-256 prefix `19243cbb2dfa` and manifest SHA-256 prefix
`56e6f3371535`. Downloaded bytes match the API and producer-log digests;
all 16 manifest report size/hash bindings and the pinned schema validate.

The complete tracked migration inventory contains only
`alembic/versions/202611020000_mvp_baseline.py` (blob `e4e0679260e8`).
Its merged Tier 0 entry reports **64/64 lines, 64/64 statements, 6/6 branches
and 4/4 function entries, all 100%**. Raw Python JSON and XML agree on the
line/branch counters, with no missing or excluded lines, missing branches
or partial branches. Function coverage is the documented **derived AST
entry metric**: the first executable body lines of `_execute`,
`_schedule_pg_cron_jobs`, `upgrade` and `downgrade` all executed.
It is not a native function counter or a count of physical SQL-string lines.

The [PostgreSQL migration producer job 128951422987](https://github.com/egorribun/university_ecosystem/actions/runs/42552001684/job/128951422987)
records actual Alembic upgrade, supported downgrade-boundary validation and
re-upgrade under coverage, then **49 focused baseline tests passed**. Its
[migration coverage artifact 13645578080](https://github.com/egorribun/university_ecosystem/actions/runs/42552001684/artifacts/13645578080)
has ZIP SHA-256 prefix `144d6b25c704`; the raw coverage-data prefix is
`1e287c14e7d7`. Its same-run, same-merge provenance and digest match the
aggregate job's recorded artifact selection in its hosted log. The gate
verified and combined this producer
with the four Python shard inputs before normalization and validation.

The pinned contract (blob `93d57cd21d2e`) requires 100% for all four metrics
and contains no legacy migration exception. The ownership mapping
(`e1477ff25992`) includes `alembic/versions/**`; the schema
(`c9181d1f51c1`), normalizer (`a763675dca33`) and validator
(`411ab3e04dbb`) are the unchanged hosted inputs. The manifest has
`validation.valid=true`, no validation errors, no missing reports and
no Tier 0 errors. Independent review verified these bindings and counters.

The owner-approved retirement of the historical 131-file exception in
[ADR-047](../adr/ADR-047-risk-based-quality-policy.md#owner-approved-retirement-of-obsolete-migration-coverage-baseline-2026-11-02-utc)
and the one-baseline inventory in [ADR-051](../adr/ADR-051-mvp-migration-baseline-squash.md)
do not themselves establish coverage; the hosted evidence above does.
This acceptance does not assign coverage to deleted revisions or establish
SQL/PLpgSQL branch coverage, schema equivalence, runtime safety, production
recovery, full CI, merge, deployment or release readiness. The evidence is
bound to the named hosted tree, not this later documentation postimage.
The later documentation commit needs its own normal hooks and required checks.
All required checks, scanner inventories, hooks and quality floors remain
unchanged. All then-open criteria, including AUD-154, retained their requirements.

---

<a id="current-scoped-supplement--2026-11-07"></a>

## Dated 485/27 scoped supplement — 2026-11-07 UTC (superseded)

At this dated checkpoint, the formal total was **485/512 (94.7%) accepted or resolved, 27 open**:
**15S / 12P / 0U / 0N**. This update adds the scoped AUD-272 claim-ledger and
sender-replay acceptance to the prior 484/28 overlay. The prior 484/28, 478/34
and 476/36 checkpoints remain dated history. This finding-specific decision
does not establish overall CI GREEN or release readiness. The 486/26 supplement
above supersedes this dated total.

### AUD-272 notification replay — hosted case-level evidence

GitHub Actions [CI - Matrix Expansion run 42376272093](https://github.com/egorribun/university_ecosystem/actions/runs/42376272093)
checked out synthetic PR merge commit `6a981e24` with tree `a981e0e2` in both
relevant jobs. A complete, untruncated tree comparison matched all **19/19**
frozen v13 source/test path-and-blob pins to that hosted tree and the local
candidate `2db3439d`. Key pinned inputs include criterion document
`docs/audits/AUDIT-2026-10.md` (`9b6a42896c5f`), notification model
(`630d7f513cd3`), delivery implementation (`39f0e548f5e0`), baseline migration
(`e4e0679260e8`), SQLite tests (`5f2e0373cefb`), PostgreSQL tests
(`73523124b49c`), owned fixture (`1aad89f07652`) and integration runner
(`574667077817`). The cited document blob is the original criterion input at
the hosted run; this later status update is not part of that run's source
binding.

The successful [unit job 128416270068](https://github.com/egorribun/university_ecosystem/actions/runs/42376272093/job/128416270068)
produced JUnit artifact `backend-pytest-report-All-Python 3.14-shard-0`
(artifact ID `13575994102`; ZIP SHA-256 prefix `57723b4975fa`). It records each
of these exact selectors once, with no skip, failure, error or teardown error:

- `tests/test_notification_delivery_once_claims.py::test_pair_already_claimed_by_another_attempt_is_not_sent`
- `tests/test_notification_delivery_once_claims.py::test_successful_send_keeps_its_claim`
- `tests/test_notification_delivery_once_claims.py::test_failed_send_releases_its_claim_so_the_retry_sends`

The last selector proves the failed first send releases its claim, the replay
sends once, exactly two sender attempts occur, and one final claim remains.

The hosted [owned-PostgreSQL integration job 128416269970](https://github.com/egorribun/university_ecosystem/actions/runs/42376272093/job/128416269970)
records all three exact selectors as `PASSED`:

- `tests/integration/test_aud262_receipt_schema_postgres.py::test_receipt_owned_fixture_never_uses_default_database`
- `tests/integration/test_aud262_receipt_schema_postgres.py::test_notification_pair_claims_commit_conflict_and_rollback_on_owned_postgres`
- `tests/integration/test_aud262_receipt_schema_postgres.py::test_notification_pair_ledger_is_unique_without_attempt_constraint`

The two database-backed selectors share one module-scoped owned PostgreSQL
container. The final selector completed without a pytest teardown error. This
establishes one hosted owned-fixture lifecycle for these functional cases; it
does not reproduce the private local scratch-database receipts, exact
post-removal volume reinspection, or Windows port-release witness.

The integration job itself failed later in its separate AUD-277 tenant-RLS
cohort validator: the runner expected 11 node IDs and observed 14; all 14
logged cases passed. The three extra passing cases were
`test_news_service_producer_is_stamped_and_rls_scoped`,
`test_transaction_local_bypass_guc_is_cleared_by_rollback_on_same_backend`
and `test_permissive_true_causality_depends_on_restrictive_tenant_policy`.
No AUD-272 selector failed or skipped. This is case-level AUD-272 evidence,
not a passing integration job or green CI result.

The owner-authorized local v13 runtime receipt (SHA-256 prefix
`8a0edc79…634f34`) remains independently **incomplete-or-failed**. Its three
SQLite cases and three PostgreSQL test bodies passed, but the strict exclusive
bind at `127.0.0.1:5433` failed during teardown with WSA10048 in both child and
outer cleanup. Exact container and volume absence and both pre-removal
scratch-database drop receipts were verified; no retry occurred. The failed
Windows bind remains unresolved and is not converted to success by the hosted
Linux run.

AUD-272 is accepted here only for the notification-pair claim-ledger and
sender-replay criterion. Provider/database crash-window atomic exactly-once
delivery, Windows port-release success, full CI success, deployment and
release readiness are not established.

---

<a id="dated-484-28-scoped-supplement--2026-11-07"></a>

## Dated 484/28 supplement — 2026-11-07 UTC (superseded)

At this dated checkpoint, the formal total was **484/512 (94.5%) accepted or resolved, 28 open**:
**16S / 12P / 0U / 0N**. The six scope additions at this checkpoint were
AUD-208, AUD-334, AUD-416, AUD-420, AUD-478 and AUD-480. The prior **478/34**
and **476/36** checkpoints remain dated history. The newer 485/27 supplement
above supersedes this checkpoint.

[Decision scopes and evidence limits](AUDIT-2026-11-06-full-reassessment.md#current-scoped-supplement--2026-11-07).
The reviewed supplemental evidence is bound to its individual source pins,
including earlier 20d4/13693/ea381 evidence snapshots. The supplemental v4
packet was captured at index tree 8ba3ea986595; the first 484 documentation
draft was prepared after staged-tree capture 6dd3cc904fff. That draft tree is
historical, not a current-index or coverage assertion; the working index has
since advanced, and no checks are claimed for the later index or these doc
updates. At draft capture, local HEAD was 9c566fa906a6 and the observed
remote-tracking ref was 067b922f10cb; local and remote were not synchronized. A later 2026-11-07 UTC observation recorded normal merge commit fbddf32f04f0 and tree 74c0c0c38f94, pushed at 04:43:56 UTC with local and remote refs matching then; applicable hooks, full SAST, and pre-push typecheck passed. A final-source guard run on that tree reported 1,180 PASS and 5 FAIL across 1,185 nodes, with no errors, skips, or warnings; the five failures remain tied to the known whole-file guard-pin approval issue. The later terminal snapshot on the same source recorded 98 successful, 23 failed, and 25 skipped checks. Full CI GREEN, all required checks passing, and release readiness are not established.
At the 74c0c0c38f94 checkpoint, the policy-file inventory was **497 dispositions /
242 baseline identities / 27 Gitleaks fingerprints / 15 Semgrep rows**. The
current policy-file inventory is **524 dispositions / 242 baseline identities /
27 Gitleaks fingerprints / 15 Semgrep rows**. The 512 total includes the previous 506 approved records, including the eight
previously approved zlib APK integrity identities restored under the 2026-11-07
ADR-047 addendum and the owner-approved AUD-428 row13 public-integrity identity,
plus three owner-approved wasm-bindgen CLI checksum identities, one Go Alpine
image checksum identity and one ZAP image checksum identity, and one Calico v3.30.3 manifest checksum
identity approved on 2026-11-12. All six appended rows expire 2027-01-10. The latest published 510-record pre-ZAP state already
includes the authorized helper and row13 one-to-one rebinds; ZAP appends only
its exact image identity and preserves all 510 records unchanged; the Calico identity appends the 512th record and preserves the prior 511. These are inventory counts only and do
not establish passing scanner results or required checks.
All 78 required context/app pairs, blocking CodeQL, hooks and quality floors
remain in force.

### AUD-454 PostgreSQL evidence

GitHub job 128336267666 on source `3b8b817e9` retained six named
borrowed-session PostgreSQL results. All six passed without skips. The
overall integration job failed later at a separate cohort receipt check.
AUD-454 remains open for the browser-frame evidence from backend removal
through JetStream revocation to ws-hub eviction.
[Hosted proof step](https://github.com/egorribun/university_ecosystem/actions/runs/42349344099/job/128336267666).

### AUD-272 local v13 evidence at the 484/28 checkpoint

The owner-authorized v13 run on local source `2db3439d` passed the three
named SQLite cases and the test bodies of all three owned PostgreSQL cases.
The 19 selected source pins also matched `47da3ae6`. The PostgreSQL phase
failed teardown because Windows returned WSA10048 on the exclusive
loopback bind after container removal. The parent independently confirmed
the exact container and volume were absent and validated both
pre-removal scratch-database receipts. The private run receipt has SHA-256
`8a0edc79...634f34`. At this dated checkpoint the local run was incomplete and AUD-272 remained open; the later hosted case-level acceptance is recorded in the current supplement above.

### Six additional scoped decisions

These decisions extend the dated 478/34 public checkpoint. The original
Russian audit wording and the normalized English descriptions in the frozen
matrix are separate sources; the English AUD-420 wording below is not a
verbatim quotation. The matrix keeps its 478/34 class and primary-report fields
as historical inputs, labels the six former Open statuses as accepted in this
484 overlay, and preserves their old remaining-action text as historical.

| ID | Current scoped decision and evidence boundary |
| --- | --- |
| AUD-208 | The finding-specific SQL rendering/DDL criterion is accepted from 13/13 owned PostgreSQL tests, three native Squawk inputs with zero issues, and offline positive/negative controls. The five explicit baseline exclusions are the complete exclusion set: no guard or SELECT path was excluded, and the global exclusion list was empty. The recorded phase still failed its immediate and 15-second loopback-release checks; later exact container/volume absence and port release were verified after 249.059 seconds. No hosted result, actual cron execution, or timely-cleanup success is claimed. |
| AUD-334 | The named real-JetStream case proves rate-limited reconnect rejection followed by missed-sequence delivery after retry, with signed resume-cursor and replay-enabled-flag assertions. The enclosing attempt retained a separate AUD-478 observer failure. The replay-disabled branch was not dynamically exercised, and a complete current-tree build is not claimed. |
| AUD-416 | Static source pins verify caller, workflow-step, and catalog wiring; the real-WASM campaign completed two iterations and 31 calls. Zero-iteration, missing-WASM, and corrupt-WASM controls failed closed. The hosted seeded 100,000-iteration campaign then passed with 900,013 cases on source `7004b60d1` (run 42480817509, job 128733468189, step `Run seeded WASM binary fuzz campaign`). |
| AUD-420 | The literal dated Russian criterion says the rescue bundle and archive inventory were absent. The frozen matrix uses a normalized English description, not a literal translation claim. The owner-authorized one-time replacement bundle and 120-row metadata CSV were independently checked for restrictive access and absence of reparse traversal. This does not restore the missing historical files, hashes, transfer fields, or cause, and grants no general backup or distribution authorization. |
| AUD-478 | The named real-JetStream ConsumerInfo checks cover both subscriptions and 60-second and 1-second test windows: cache.invalidate uses DeliverNew; cache.revoke uses DeliverByStartTime; AckWait is 60 seconds, MaxDeliver is 20, and InactiveThreshold is 300 seconds. Exact owned resources were absent after cleanup. Two nonfatal stream-not-found cleanup diagnostics remain preserved with origin unproved. No seven-day backlog fixture, whole-index build, warning-free run, or hosted result is claimed. |
| AUD-480 | The supplement records five passed local npm CLI cases using a loopback synthetic registry; no separate raw local pytest receipt was located. The cited frontend PR gate covers npm info visibility and production, development, optional, and peer dependencies. Its named hosted steps Verify npm audit scope with a local registry and Block moderate and low npm advisories passed. The repository-root Trivy filesystem gate scans HIGH/CRITICAL with unfixed findings enabled, fails on findings, and reasserts the captured result; the named hosted steps Run Trivy vulnerability scanner (filesystem) and Re-assert Trivy filesystem and configuration gates passed. A negative control ran on 2026-11-08 with the checksum-pinned Trivy 0.75.0 archive, the repository's `trivy.yaml` and a one-package lockfile fixture (`ip` 2.0.1, vulnerability DB updated 2026-11-08 06:39 UTC). The configuration alone exits 0 with no finding. With the gate's `TRIVY_IGNORE_UNFIXED=false` it exits 1 and reports `CVE-2024-29415` HIGH with no fixed version. No fresh full-tree scan, live advisory inventory, global scan clearance, or root release-tooling medium/low coverage is claimed. |

The immutable private supplemental-six v4 manifest, its metadata-correction
addendum, six adjudications and independent reviews bind the detailed receipts.
Two stale packet labels are explicitly corrected by that addendum without
rewriting the preserved evidence. AUD-420's frozen primary-report hash differs
from the later preserved report and is disclosed rather than reconstructed.

---

<a id="decision-summary"></a>
<a id="previous-public-checkpoint--2026-11-07"></a>

## Dated 478/34 public checkpoint — 2026-11-07 (superseded)

This review preserves the prior 452 accepted IDs and adds 25 criterion-specific scoped acceptances plus the AUD-384 false-positive retraction: **478 / 512 (93.4%) accepted or resolved, with 34 open**. AUD-384 corrects the original causal finding; it does not accept live notification delivery. The 2026-11-06 23:59 UTC checkpoint at 476 / 512 and 36 open is preserved below as dated history.

The 60-row input complement preserves the primary reports and their November 6 classes; those reports and most associated evidence bind to audit tree `20d4a080aeb0`. The current reviewed index snapshot is tree `ea381c19bda1`, with local checkout HEAD `8a4367b3599a`. No local/remote synchronization or overall gate result is claimed. The current inventory contains **497** security dispositions, baseline **242**, Gitleaks **27**, and Semgrep **15**. These are inventory counts, not scan results. The previous 476/36 documentation checkpoint was based on index tree `13693bbf3d16`; this report records the subsequent AUD-422/AUD-423 adjudications and AUD-346 class change.

The scoped receipts do not establish full CI GREEN, release readiness, all 78 required context/app pairs, or hosted validation for the new documentation postimages. The 497-record security inventory is not a passing scan.

## Previous cohort checkpoint — 2026-11-06 23:59 UTC

The earlier source-bound documentation checkpoint recorded **476 / 512 (93.0%) accepted or resolved, 36 open**, with classes **19S / 15P / 1U / 1N**. Its current class lists were:

- **S (19):** AUD-154, AUD-164, AUD-169, AUD-178, AUD-188, AUD-208, AUD-226, AUD-272, AUD-321, AUD-334, AUD-347, AUD-375, AUD-378, AUD-416, AUD-429, AUD-438, AUD-454, AUD-478, AUD-501.
- **P (15):** AUD-167, AUD-189, AUD-251, AUD-313, AUD-322, AUD-360, AUD-373, AUD-381, AUD-422, AUD-423, AUD-428, AUD-432, AUD-480, AUD-483, AUD-484.
- **U (1):** AUD-346.
- **N (1):** AUD-420.

That dated checkpoint described AUD-422 and AUD-423 as open (P), and AUD-346 as open (U). The current update accepts AUD-422 only for its configuration-documentation and inventory-contract criterion, accepts AUD-423 for the updated documentation/source-alignment surfaces, and moves AUD-346 from U to S because the source correction is integrated while live Kind proof remains pending. The previous classification is retained here and in the private matrix; primary-report implementation/proof fields are not rewritten.

<a id="current-34-finding-complement"></a>

## Dated 34-finding complement — previous 478/34 checkpoint

The classes at the dated 478/34 checkpoint were **20S / 13P / 0U / 1N = 34**. S means source fixed with criterion proof still pending; P partial; U unfixed; N unproven. This is the explicit current-tree assessment, not a mechanical mapping from implementation fields or the dated primary-report classes.

At this 478/34 checkpoint, AUD-422 and AUD-423 had left the open set by scoped acceptance and AUD-346 had moved U→S; live Kind injection/degradation/recovery proof remained unrun. AUD-208 was still open before its later PostgreSQL/Squawk supplement. AUD-484 remained P on partial alert inventory evidence; exact-snapshot Trivy analysis and a fresh Dependabot comparison remained open.

The 478/34 checkpoint's indexed source pins included the AUD-208 renderer/test and AUD-378 verifier/tests carried forward from the prior review; their criterion proof was pending at that time. Its AUD-346 workflow/test and AUD-423 documentation/source-alignment pointers were pinned to tree `ea381c19bda1` in the private matrix. The exact source and receipt hashes remain in the private package manifest.

- **S (20):** AUD-154, AUD-164, AUD-169, AUD-178, AUD-188, AUD-208, AUD-226, AUD-272, AUD-321, AUD-334, AUD-346, AUD-347, AUD-375, AUD-378, AUD-416, AUD-429, AUD-438, AUD-454, AUD-478, AUD-501.
- **P (13):** AUD-167, AUD-189, AUD-251, AUD-313, AUD-322, AUD-360, AUD-373, AUD-381, AUD-428, AUD-432, AUD-480, AUD-483, AUD-484.
- **U (0):** none.
- **N (1):** AUD-420.

That dated checkpoint accepted AUD-422 for its configuration-documentation/inventory-contract criterion and AUD-423 for source alignment across updated documentation surfaces; AUD-346 moved U→S after its source correction was integrated. AUD-346 remained open until live Kind proof demonstrates injection, measured degradation, cleanup and recovery. AUD-208's PostgreSQL/Squawk proof was unproven at that checkpoint and is addressed only within the current supplement above; AUD-484 remained open. AUD-269 and AUD-474 retain only the narrow scopes described below. The expanded HNSW/index catalog flags and full live-stand behavior are not accepted; private proposals are not counted as applied changes.

## Complete 60-row reassessment matrix (478/34 baseline with 484 overlay)

The Nov 6 class and primary-proof columns preserve the dated baseline. The Current outcome column also marks the later 490/512, 494/512, 502/512 and 510/512 acceptances; for those rows the remaining-action text is kept as dated history and the evidence is in the supplements above. This matrix preserves the 484/512 overlay and records the later AUD-226 acceptance; the AUD-272 and AUD-226 decisions are in their supplements above. For AUD-208, AUD-334, AUD-416, AUD-420, AUD-478 and AUD-480, the prior Open status is labelled as such and the original remaining-action text is retained only as the historical 478/34 action. Historical migration paths are not asserted as current files.

| ID | Original criterion | Nov 6 class | Primary implementation / proof | Current outcome | Current source pointer | Remaining action |
| --- | --- | --- | --- | --- | --- | --- |
| AUD-073 | White text on sent messages has insufficient contrast on the light violet gradient. The source contract measures adequate normal-text contrast at WCAG AA 4.5:1. | S | fixed / sufficient | Scoped acceptance; see decision section | `frontend/src/components/messenger/ChatWindow.tsx:746` (snapshot, blob `91c4f11d2b5d`); `frontend/src/styles/tokens/messenger.css:95` (snapshot, blob `2425bc81977c`) | No additional action for this finding-specific scope; limitations below remain. |
| AUD-154 | frontend/tests/e2e/chat-realtime.spec.ts:127-128; frontend/src/components/messenger/ChatWindow.tsx:986-994 — the delivery test waits for a marker the status renderer does not produce. | S | fixed / partial | Scoped acceptance at 512/512 (was Open (S) at 511/512); see [decision section](#scoped-aud-154-acceptance--2026-11-29) | `frontend/tests/e2e/chat-realtime.spec.ts:125` (snapshot, blob `b568a66b29ac`); `frontend/src/components/messenger/ChatWindow.tsx:1008` (snapshot, blob `91c4f11d2b5d`) | Run the named delivery case with REALTIME_E2E=true against the real backend/WebSocket stack on this source tree, and retain the case-level Playwright result and source/test blob binding; confirm the case was not skipped. |
| AUD-164 | The backend sees the gateway IP, causing anonymous login, registration, MFA, and password-reset requests from different clients to share rate-limit buckets (docs/audits/AUDIT-2026-10.md:191). | P | fixed / partial | Scoped acceptance at 494/512 (was Open (S) at 490/512) | `docs/audits/AUDIT-2026-10.md:191` (snapshot, blob `ce20147fdbee`); `app/core/ratelimit/utils.py:172` (snapshot, blob `afef0bb756c3`) | Historical 490/512 remaining action: Source-bind an invocation path for the existing no-mount probe, then perform one owner-leased run against actual Docker-inspected Caddy, gateway, and backend peers. Record named per-route results for two distinct clients plus X-Forwarded-For, X-Real-IP, Forwarded, and direct-backend spoof negatives; bind the observation to this source tree and verify before/after topology witnesses and exact probe cleanup. Current evidence and its scope limits are in the supplement above. |
| AUD-167 | AUDIT-2026-10.md:194 — “Rate-limit gateway and ws-hub collapses to one proxy IP.” Distinct clients behind the same explicitly trusted proxy must receive distinct IP rate-limit buckets; untrusted forwarded headers must not allow bucket rotation. | P | partial / partial | Scoped acceptance at 506/512 (was Open (P) at 502/512) | `docs/audits/AUDIT-2026-10.md:194` (snapshot, blob `ce20147fdbee`); `services/gateway/cmd/gateway/main.go:604` (snapshot, blob `87d471f684ea`) | Historical 502/512 remaining action: With owner-selected trusted proxy peer CIDRs and target topology, run a bounded two-client and forged-forwarded-header check through the actual Caddy-to-Gateway and Caddy-to-ws-hub paths; record source/config-bound results. The previous Compose binder must first satisfy its Docker IpcMode precondition. |
| AUD-169 | file-processor fails to start in staging/production because NetworkPolicy blocks its connection to revocation Redis (docs/audits/AUDIT-2026-10.md:196). | P | fixed / missing | Scoped acceptance at 510/512 (was Open (S) at 506/512) | `charts/university-ecosystem/templates/network-policy.yaml:709` (snapshot, blob `2c11ef6f7464`); `charts/university-ecosystem/templates/file-processor-deployment.yaml:35` (snapshot, blob `f5b8bdc8aee7`) | Historical 506/512 remaining action: When an owner-authorized staging/production-equivalent namespace is available, run the AUD-169 portion of the prepared harness against the actual file-processor and dedicated Redis at this source/image digest. Privately confirm their namespace/release identity and the Secret URL host; record same-release TCP/6379 reachability through Pod IP and Service, startup and authenticated PING, plus cross-release/unrelated-source denial with same-destination controls and attributable CNI verdicts. Keep credentials out of the receipt. Current evidence and scope limits are in the 2026-11-17 supplement above. |
| AUD-178 | Prevent reset-password bearer tokens in legacy query/path URLs from appearing in access logs via Referer or in CSP reports. | P | fixed / partial | Scoped acceptance at 494/512 (was Open (S) at 490/512) | `services/caddy/Caddyfile:24` (snapshot, blob `330c365dcc73`); `frontend/src/server.ts:126` (snapshot, blob `e7992cd94b47`) | Historical 490/512 remaining action: Run the current AUD-178 live Playwright spec through the owned Caddy/SSR stand with synthetic query and path tokens before hydration. Require the browser Referer and CSP assertions plus the current correlated Caddy-log verifier to pass, and retain value-free receipts. A local stand result would not attest a production deployment. Current evidence and its scope limits are in the supplement above. |
| AUD-188 | The file-processor JWKS endpoint is denied by NetworkPolicy, causing RS256 tokens to be rejected after roughly 24 hours (docs/audits/AUDIT-2026-10.md:276). | P | fixed / partial | Scoped acceptance at 510/512 (was Open (S) at 506/512) | `charts/university-ecosystem/templates/file-processor-deployment.yaml:2` (snapshot, blob `f5b8bdc8aee7`); `charts/university-ecosystem/templates/network-policy.yaml:515` (snapshot, blob `2c11ef6f7464`) | Historical 506/512 remaining action: In an owner-authorized isolated environment matching each target cluster's CNI and resolved chart values, execute the documented AUD-188 protocol: prove direct Pod IP and Service reachability to the actual JWKS URL with HTTP 200 and no redirect from the file-processor namespace; prove same-release allowance and sibling/unrelated denial with same-destination controls and CNI verdicts; then demonstrate per-replica key B refresh without restart using the authentication boundary. Record endpoint, effective policy, CIDR, and DNAT observations. Current evidence and scope limits are in the 2026-11-17 supplement above. |
| AUD-189 | The chart NetworkPolicy permits TCP/443 and DNS egress to any destination, including in-cluster services (AUDIT-2026-10.md:277; original source pointer network-policy.yaml:146-148). | P | partial / partial | Scoped acceptance at 510/512 (was Open (P) at 506/512) | `docs/audits/AUDIT-2026-10.md:277` (snapshot, blob `ce20147fdbee`); `charts/university-ecosystem/templates/network-policy.yaml:734` (snapshot, blob `2c11ef6f7464`) | Historical 506/512 remaining action: For the target deployment and source SHA, bind resolved chart values and all additive NetworkPolicies to actual Pod/Service CIDRs and the CNI, then execute the documented same-destination-controlled probes for TCP/443 to private PodIP, ClusterIP, link-local, and approved public listeners, plus UDP/TCP DNS to the real resolver and a controlled non-resolver; retain correlated CNI verdicts. Current evidence and scope limits are in the 2026-11-17 supplement above. |
| AUD-208 | The Squawk gate must not pass guard migrations with no lintable SQL and must not be weakened by rule exclusions. | P | partial / partial | Scoped acceptance at 484/512 (was Open at 478/512) | `.github/workflows/ci.yml:1553` (snapshot, blob `f6ecac56cbf6`); `scripts/quality/render_live_alembic_sql.py:234` (snapshot, blob `27febaf0f99c`) | Historical 478/512 remaining action: Run a named PostgreSQL+Squawk guard case bound to this tree that proves DO/SELECT guard SQL is retained or causes a fail-closed result when no lintable DDL is captured; include an empty/no-op negative control and confirm only the exact documented baseline exclusions apply. Current evidence and its scope limits are in the supplement above. |
| AUD-226 | Tier-0 migration sources under alembic/versions/** must participate in the 100% coverage requirement; each tracked Tier-0 migration must be evidenced and meet 100% line, statement, branch, and function coverage. | P | fixed / missing | Scoped acceptance at 486/512 (was Open at 485/512) | `docs/audits/AUDIT-2026-10.md:313` (snapshot, blob `ce20147fdbee`); `quality/quality-contract.json:268` (snapshot, blob `93d57cd21d2e`) | Historical 485/512 remaining action: Run the source-bound Coverage & Quality Policy Gate for snapshot tree 20d4/current source after the Python and PostgreSQL migration coverage artifacts are produced; retain its valid merged manifest and per-file Tier-0 output showing every tracked alembic/versions migration at 100% for all four metrics with no exception. Current evidence and limits are in the AUD-226 supplement above. |
| AUD-245 | The KSV Trivy ignore entries reported at .trivyignore:17-26 were global, lacked manifest path scope, and had an expired review period. | U | fixed / sufficient | Scoped acceptance; see decision section | `.trivyignore:7` (snapshot, blob `03c6c6fad623`); `.trivyignore.yaml:6` (snapshot, blob `9c12f93dbdca`) | No additional action for this finding-specific scope; limitations below remain. |
| AUD-251 | The SPIRE agent receives cluster-wide nodes/proxy get/list/watch permissions. | P | partial / partial | Scoped acceptance at 506/512 (was Open (P) at 502/512) | `k8s/spire/spire-rbac.yaml:91` (snapshot, blob `5d871c81f229`); `k8s/spire/README.md:62` (snapshot, blob `8b730d4fa69f`) | Historical 502/512 remaining action: Owner confirmed 2026-11-07 that no target Kubernetes profile is selected and no deployment is authorized. The isolated Kind profile remains reference-only and establishes no target-cluster settings or closure; AUD-251 stays Open (P). No acceptance, count, or policy changes. Next obtain owner selection of the kubelet profile and node lifecycle; then consider the nodes/pods-only role and fail-closed all-node gate, followed by target-cluster effective-RBAC evidence (including nodes/proxy get/list/watch) and real agent/workload SVID plus mTLS success and negative controls. |
| AUD-269 | Reconcile 202603280001 removes approximately 15 hot-path indexes without restoring them. | P | fixed / sufficient | Scoped acceptance; see decision section | `docs/audits/AUDIT-2026-10.md:465` (snapshot, blob `ce20147fdbee`); `alembic/versions/202611020000_mvp_baseline.py:2060` (snapshot, blob `e4e0679260e8`) The cited revision `202603280001_reconcile_post_uuid_migration_drift.py` is pre-squash (ADR-051); read it with `git show 2eb51a77e^:alembic/versions/202603280001_reconcile_post_uuid_migration_drift.py`. | No additional action for this finding-specific scope; limitations below remain. |
| AUD-272 | UNIQUE «delivery once» включает attempted_at и не препятствует повторным пушам | U | fixed / missing | Open (S) | `app/models/notifications.py:269` (snapshot, blob `630d7f513cd3`); `app/services/notifications/delivery.py:367` (snapshot, blob `39f0e548f5e0`) | Run the named owned-PostgreSQL cases and the sender-count replay case against this snapshot, capturing per-case results and source/test blob identities; do not infer success from the aggregate hosted shard. |
| AUD-275 | The historical migration builds indexes on messages and users without CONCURRENTLY while its docstring promises concurrent creation. | P | fixed / sufficient | Scoped acceptance; see decision section | `docs/adr/ADR-051-mvp-migration-baseline-squash.md:185` (snapshot, blob `905f99cd4ff5`); `alembic/versions/202611020000_mvp_baseline.py:30` (snapshot, blob `e4e0679260e8`) | No additional action for this finding-specific scope; limitations below remain. |
| AUD-277 | The AUDIT-2026-10 entry alleges that the historical migration's permissive USING (true) policy on eight tables prevents tenant isolation. Assess whether that unconditional policy itself bypassed the concurrent restrictive tenant policy; NULL-tenant visibility and the user-settable app.bypass_rls GUC are separate concerns under AUD-360/AUD-450. | N | fixed / partial | Scoped acceptance; see decision section | `alembic/versions/202607230001_multi_tenant_rls.py @ historical commit b011221c2:134` (historical, blob `2260227d65fe`); `alembic/versions/202607230001_multi_tenant_rls.py @ historical commit b011221c2:145` (historical, blob `2260227d65fe`) | No additional action for this finding-specific scope; limitations below remain. |
| AUD-278 | The upgrade chain drops the GIN index on events.search_vector and does not leave it restored. | P | fixed / sufficient | Scoped acceptance; see decision section | `docs/audits/AUDIT-2026-10.md:474` (snapshot, blob `ce20147fdbee`); `alembic/versions/202611020000_mvp_baseline.py:1531` (snapshot, blob `e4e0679260e8`) | No additional action for this finding-specific scope; limitations below remain. |
| AUD-309 | scripts/live_stand.py subprocess calls lack timeouts and lifecycle lock acquisition can wait indefinitely. | S | fixed / sufficient | Scoped acceptance; see decision section | `scripts/live_stand.py:1302` (snapshot, blob `aa4733565860`); `scripts/live_stand.py:3421` (snapshot, blob `aa4733565860`) | No additional action for this finding-specific scope; limitations below remain. |
| AUD-313 | Owned-stand seeding must not be authorized by environment variables alone, and reseeding must not overwrite the existing administrator password (original audit row: 'Гейт owned-stand основан на переменных окружения; сид переписывает пароль администратора'). | U | partial / partial | Scoped acceptance at 502/512 (was Open (P) at 494/512) | `scripts/seed_target.py:85` (snapshot, blob `e8b0d8a7c9cc`); `scripts/live_stand.py:5176` (snapshot, blob `aa4733565860`) | Historical 494/512 remaining action: The seed-side check in blob `5f70056b019b` requires one exact read-only record mount and rejects a matching ordinary file. The seed record is unsigned and its origin relies on the authorized launcher. The 91 focused tests cover the seed gate and existing admin handling. Run one source-bound seed through live_stand on an isolated owner-controlled Compose stand to verify the actual read-only mount and cleanup. Current evidence and its scope limits are in the supplement above. |
| AUD-321 | The E2E test has conditional checks with an annotation branch that lets the test pass green. | S | fixed / partial | Scoped acceptance at 502/512 (was Open (S) at 494/512) | `docs/audits/AUDIT-2026-10.md:517` (snapshot, blob `ce20147fdbee`); `frontend/tests/e2e/rate-limit-ux.spec.ts:45` (snapshot, blob `7e8c154ec902`) | Historical 494/512 remaining action: Run the two named Playwright cases from frontend/tests/e2e/rate-limit-ux.spec.ts against this exact snapshot and retain per-case output plus the retry-after-timing attachment and source-tree preflight; confirm the persistent-429 case observes routed rejections and the retry case records statuses [429, 200] with the asserted delay. Current evidence and its scope limits are in the supplement above. |
| AUD-322 | The original AUD-322 finding is that the event CRUD integration test and nightly chaos resilience cases can silently skip after authentication or chaos-user/chat precondition failures. In the configured integration run, those cases must fail visibly rather than count as skipped, and the nightly selector must include the named resilience cases. The criterion does not establish live SpiceDB authorization. | S | partial / partial | Scoped acceptance at 502/512 (was Open (P) at 494/512) | `docs/audits/AUDIT-2026-10.md:518` (snapshot, blob `ce20147fdbee`); `tests/integration/test_full_stack_flow.py:140` (snapshot, blob `e4fd08f4dad0`) | Historical 494/512 remaining action: Add or identify a seed for the owned chaos account and one visible chat in nightly setup, then execute the five named test_resilience cases on this exact tree against the real owned Compose stack and retain JUnit that the validator accepts (five passed, zero skips/failures). Current evidence and its scope limits are in the supplement above. |
| AUD-327 | The October audit reports that upgrading through historical revision 148642dd1207 fails on a legacy database with users whose role values are uppercase (original citation: alembic/versions/148642dd1207_fix_missing_tables.py:782-794). | U | fixed / sufficient | Scoped acceptance; see decision section | `docs/audits/AUDIT-2026-10.md:523` (snapshot, blob `ce20147fdbee`); `docs/adr/ADR-051-mvp-migration-baseline-squash.md:39` (snapshot, blob `905f99cd4ff5`) The cited revision `148642dd1207_fix_missing_tables.py` is pre-squash (ADR-051); read it with `git show 2eb51a77e^:alembic/versions/148642dd1207_fix_missing_tables.py`. | No additional action for this finding-specific scope; limitations below remain. |
| AUD-332 | The October audit marked tests/test_start_docker_live_owner_key_paths.py:170-177 because the when_supported symlink tests created symlinks without checking whether native symlink creation was supported. Scope: gate those test cases on actual symlink capability. | S | fixed / sufficient | Scoped acceptance; see decision section | `tests/symlink_support.py:28` (snapshot, blob `05b184a700fd`); `tests/test_start_docker_live_owner_key_paths.py:172` (snapshot, blob `75c812b698c7`) | No additional action for this finding-specific scope; limitations below remain. |
| AUD-334 | Replay пропускается при rate limit или выключенном replay, пропуск не досылается (replay is skipped on rate limit or when replay is disabled; the missed replay is not sent later). | P | fixed / partial | Scoped acceptance at 484/512 (was Open at 478/512) | `services/ws-hub/pkg/hub/client.go:529` (snapshot, blob `68b0ae5e1a01`); `frontend/src/hooks/useChatWebSocket.ts:767` (snapshot, blob `d6d4568bcefa`) | Historical 478/512 remaining action: Execute the optional JetStream integration tests on this snapshot, including TestIntegrationAUD334RejectedResumeReconnectsAndReplaysFromJetStream, and record the named assertion that the previously missed sequence is delivered after resume recovery. Current evidence and its scope limits are in the supplement above. |
| AUD-346 | AUD-346: the nightly chaos-loadtest job must evaluate recovery; invoking the runner only with --dry-run lets valid manifests exit 0 without target traffic, fault injection, or recovery validation, so the job can be green without testing resilience. | S | fixed / missing | Scoped acceptance at 502/512 (was Open (S) at 494/512) | `.github/workflows/nightly-full-gate.yml` (tree `ea381c19bda1`); `scripts/chaos/run_chaos_loadtest.py`; `tests/test_aud346_candidate_workflow.py`; `tests/test_aud346_live_fault_impact.py` | Historical 494/512 remaining action: Run the owner-authorized live nested-cgroup Kind proof with confirmed injection, measured target degradation, guarded cleanup and recovery; retain a named receipt bound to this source tree. The current 43 focused tests are not a live runtime proof. Current evidence and its scope limits are in the supplement above. |
| AUD-347 | The nightly MinIO chaos suite never executes because the workflow supplies environment variable names the tests do not consume (docs/audits/AUDIT-2026-10.md:543). | S | fixed / missing | Scoped acceptance at 502/512 (was Open (S) at 494/512) | `docs/audits/AUDIT-2026-10.md:543` (snapshot, blob `ce20147fdbee`); `docs/audits/AUDIT-2026-10-31-review.md:95` (snapshot, blob `5d89d423c58f`) | Historical 494/512 remaining action: After the snapshot source is on main, inspect the existing nightly Chaos Engineering (ToxiProxy) job and retain a source-bound JUnit receipt showing the two current S3 case names exactly once with no skips, failures or errors. If an unrelated chaos case blocks artifact upload, retain the exact named-case JUnit/log results and bind them to the same source SHA. Current evidence and its scope limits are in the supplement above. |
| AUD-348 | AUDIT-2026-10.md:544: Upgrade 148642dd1207 removes Spotify tokens from users without transferring them. The dated reconciliation narrows the remaining historical loss case to an existing spotify_integrations row that blocks backfill before the legacy user columns are dropped. | P | fixed / sufficient | Scoped acceptance; see decision section | `docs/audits/AUDIT-2026-10.md:544` (snapshot, blob `ce20147fdbee`); `docs/audits/AUDIT-2026-10-30-reconciliation.md:369` (snapshot, blob `6c8637f0bb3d`) The cited revision `148642dd1207_fix_missing_tables.py` is pre-squash (ADR-051); read it with `git show 2eb51a77e^:alembic/versions/148642dd1207_fix_missing_tables.py`. | No additional action for this finding-specific scope; limitations below remain. |
| AUD-350 | The historical 202603280001 migration changes stored_events.created_at to TIMESTAMPTZ by altering the existing column, rewriting the outbox table. | P | fixed / sufficient | Scoped acceptance; see decision section | `docs/audits/AUDIT-2026-10.md:546` (snapshot, blob `ce20147fdbee`); `alembic/versions/202603280001_reconcile_post_uuid_migration_drift.py:622` (historical, blob `f71934a46e83`) The cited revision `202603280001_reconcile_post_uuid_migration_drift.py` is pre-squash (ADR-051); read it with `git show 2eb51a77e^:alembic/versions/202603280001_reconcile_post_uuid_migration_drift.py`. | No additional action for this finding-specific scope; limitations below remain. |
| AUD-360 | RLS rows with tenant_id IS NULL are visible to all tenants, and the application does not write tenant_id. | P | partial / missing | Scoped acceptance at 490/512 (was Open (P) at 486/512) | `docs/audits/AUDIT-2026-10.md:579` (snapshot, blob `ce20147fdbee`); `alembic/versions/202611020000_mvp_baseline.py:103` (snapshot, blob `e4e0679260e8`) | Historical 486/512 remaining action: Run the snapshot-bound owned-PostgreSQL AUD-360 cases for NULL-row visibility, the actual NewsService and notification producers, and the bypass scheduler with cross-tenant/NULL negative controls. Confirm every remaining ordinary API insert path has transaction tenant context and every bypass producer supplies tenant ownership explicitly. Current evidence and its scope limits are in the supplement above. |
| AUD-373 | Internal HTTP requests to the backend carry tokens and identity without TLS (original target: gateway-deployment.yaml). | U | partial / partial | Scoped acceptance at 490/512 (was Open (P) at 486/512) | `docs/audits/AUDIT-2026-10.md:592` (snapshot, blob `ce20147fdbee`); `charts/university-ecosystem/templates/gateway-deployment.yaml:95` (snapshot, blob `995929b7e065`) | Historical 486/512 remaining action: Obtain owner acceptance of ADR-052 or record the replacement decision; the snapshot still marks this transport proposal unaccepted. Run the hosted Kind proof against the reviewed current source, require A/B/C/D to pass, and retain B's exact certificate-required TLS rejection diagnostic. Do not treat contract tests or a B failure with missing output as that proof. Current evidence and its scope limits are in the supplement above. |
| AUD-375 | Service-worker queue replay can omit the CSRF header, retain a record after HTTP 403, and run without mutual exclusion across replay passes. | P | fixed / partial | Scoped acceptance at 502/512 (was Open (S) at 494/512) | `frontend/src/sw/offline.ts:432` (snapshot, blob `13205676d3ee`); `frontend/src/sw/offline.ts:782` (snapshot, blob `13205676d3ee`) | Historical 494/512 remaining action: Execute both cases in the snapshot's frontend/tests/e2e/audit375-service-worker.spec.ts in Chromium and archive a receipt bound to this source tree and test blob; this is the smallest discriminating check for actual cookie/header forwarding, 403 removal, worker contention, and takeover recovery. Current evidence and its scope limits are in the supplement above. |
| AUD-378 | The SLSA Provenance Dry-Run included in CI Success checked only whether ci.yml existed; it must verify provenance rather than accept file presence. | U | partial / partial | Scoped acceptance at 502/512 (was Open (S) at 494/512) | `docs/audits/AUDIT-2026-10.md:597` (snapshot, blob `ce20147fdbee`); `.github/workflows/ci.yml:1019` (snapshot, blob `f6ecac56cbf6`) | Historical 494/512 remaining action: Make the verifier handle multiple gh verification results by selecting the unique result matching the exact current run invocation and artifact claims; add a two-valid-result regression and an ambiguity negative control. Obtain one passing hosted push run from the final reviewed source showing the exact frontend-dist archive digest and verified certificate/run claims, with provenance-check and CI Success passing. Current evidence and its scope limits are in the supplement above. |
| AUD-380 | The October audit says .semgrep.yml claims Semgrep runs in CI, but no Semgrep scanner job exists (.semgrep.yml:20-21). | U | fixed / sufficient | Scoped acceptance; see decision section | `docs/audits/AUDIT-2026-10.md:599` (snapshot, blob `ce20147fdbee`); `.semgrep.yml:1` (snapshot, blob `94a21ff83822`) | No additional action for this finding-specific scope; limitations below remain. |
| AUD-381 | AUD-381: DAST, Scorecard и sqlmap не блокируют и не публикуют находки (scorecard.yml:77). | P | partial / missing | Scoped acceptance at 511/512 (was Open (P) at 510/512) | `.github/workflows/dast.yml:188` (snapshot, blob `cf8f833a6be2`); `scripts/quality/nuclei_findings_gate.py:42` (snapshot, blob `5921cf6c4f57`) | Add a real ZAP SARIF producer from the JSON report (or use a pinned producer that emits SARIF) and apply an owner-approved alert threshold; the current pinned action neither emits the expected SARIF file nor fails on alerts by default. *Superseded 2026-11-12: the ZAP job now uses scripts/quality/zap_workflow.py and scripts/quality/zap_sarif_producer.py.* Obtain an owner decision on the Scorecard Vulnerabilities floor; value 0 currently allows every valid vulnerability score. After source changes, run the current-source Nuclei, Scorecard, ZAP, and SQLMap flows with clean and known-finding controls, then retain named job outcomes, uploaded reports, and source/workflow SHA bindings. |
| AUD-384 | AUDIT-2026-10.md says the nightly Slack notification is not sent because the send step reads its own step-level env in if (.github/workflows/nightly-full-gate.yml:1066-1074). | S | fixed / sufficient | Original causal finding retracted as false positive | `docs/audits/AUDIT-2026-10.md:603` (snapshot, blob `ce20147fdbee`); `.github/workflows/nightly-full-gate.yml:1078` (snapshot, blob `d4a5c83ea53d`) | Keep the current output-gate rewrite and any live delivery claim distinct. |
| AUD-392 | The original AUD-392 entry says HIBP leaked-password screening is off by default and not required in production (docs/audits/AUDIT-2026-10.md:611). Its merged companion says password-policy defaults are weaker than a reasonable minimum and are not overridden in production (line 734). The fix scope is deployed-default HIBP screening with explicit production disable rejected, plus stronger password defaults; it does not require live HIBP service availability. | S | fixed / sufficient | Scoped acceptance; see decision section | `docs/audits/AUDIT-2026-10.md:611` (snapshot, blob `ce20147fdbee`); `docs/audits/AUDIT-2026-10.md:734` (snapshot, blob `ce20147fdbee`) | No additional action for this finding-specific scope; limitations below remain. |
| AUD-393 | The specific migration alembic/versions/202602010004_drop_legacy_columns.py (originally cited at lines 117-140) swallows DDL errors and mutates module state. | P | fixed / sufficient | Scoped acceptance; see decision section | `docs/audits/AUDIT-2026-10.md:612` (snapshot, blob `ce20147fdbee`); `docs/adr/ADR-051-mvp-migration-baseline-squash.md:39` (snapshot, blob `905f99cd4ff5`) | No additional action for this finding-specific scope; limitations below remain. |
| AUD-414 | The Rust crypto APIs accept scrypt N=1 and PBKDF2 iterations=1. | P | fixed / sufficient | Scoped acceptance; see decision section | `docs/audits/AUDIT-2026-10.md:633` (snapshot, blob `ce20147fdbee`); `frontend/rust-crypto/src/lib.rs:65` (snapshot, blob `b13a1e4e61dd`) | No additional action for this finding-specific scope; limitations below remain. |
| AUD-416 | AUDIT-2026-10 exact criterion: «wasm-fuzzer завершается с кодом 0 без фаззинга и нигде не подключён» (frontend/scripts/wasm-fuzzer.mjs:14-26). | P | fixed / partial | Scoped acceptance at 484/512 (was Open at 478/512) | `frontend/scripts/wasm-fuzzer.mjs:66` (snapshot, blob `df804f11cddf`); `frontend/scripts/wasm-fuzzer.mjs:448` (snapshot, blob `df804f11cddf`) | Historical 478/512 remaining action: Run the named seeded WASM campaign step in the Frontend Tests / WASM Contract Tests hosted job on this exact source tree and retain its successful step log with source-tree provenance. Current evidence and its scope limits are in the supplement above. |
| AUD-420 | The rescue bundle and archive inventory referenced by docs/audits/INDEX.md and the MVP plan were absent on disk at the documented local paths. | N | unproven / partial | Scoped acceptance at 484/512 (was Open at 478/512) | `docs/audits/AUDIT-2026-10.md:639` (snapshot, blob `ce20147fdbee`); `docs/audits/INDEX.md:288` (snapshot, blob `96d9ab020205`) | Historical 478/512 remaining action: Root owner decides whether the current repository object store plus the incremental branch-cleanup bundle satisfies the private-retention requirement, and chooses a durable private location before any copy or move. The branch-cleanup bundle alone is not a standalone full-history backup because it requires two prerequisite commits. Current evidence and its scope limits are in the supplement above. |
| AUD-422 | CONFIGURATION.md covered only 95 of 290 typed Settings fields and omitted some environment variables read outside Settings (docs/audits/AUDIT-2026-10.md:641). | P | fixed / partial | Scoped acceptance; see decision section | `CONFIGURATION.md`; `tests/test_configuration_settings_inventory.py`; `tests/test_configuration_reference.py`; `tests/test_configuration_outside_settings_drift.py` (tree `ea381c19bda1`) | No additional action for this documentation and inventory-contract criterion; limits below remain.
| AUD-423 | Correct documented numbers, paths, and defaults in README.md, README.ru.md, SECURITY.md, DEPLOY.md, and AGENTS.md that disagree with code; the original finding cites README.md:228 and README.ru.md:226. | P | partial / partial | Scoped acceptance; see decision section | `README.md`; `README.ru.md`; `SECURITY.md`; `AGENTS.md`; `docs/DEPLOY.md`; `docs/DEPLOY.en.md`; `app/auth/security.py`; `tests/test_docs_source_alignment_static.py`; `tests/test_argon2id_variant_enforcement.py` (tree `ea381c19bda1`) | No additional action for the documented source-alignment criterion; limits below remain.
| AUD-428 | Approximately 140 Python, 17 Go, and about 30 TypeScript test blocks lacked result checks. The criterion is a complete cross-language census and correction of test blocks that do not check results. | P | partial / partial | Scoped acceptance at 490/512 (was Open (P) at 486/512) | `docs/audits/AUDIT-2026-10.md:647` (snapshot, blob `ce20147fdbee`); `docs/audits/AUDIT-2026-10-30-reconciliation.md:877` (snapshot, blob `6c8637f0bb3d`) | Historical 486/512 remaining action: Produce and preserve a reproducible Python and Go test-block census against this tree, with assertion-free negative controls; enumerate and correct all remaining resultless blocks, then record named runs. Add frontend negative controls for assertion-shaped no-ops and expect calls without matchers, and refine the classifier where they pass. Current evidence and its scope limits are in the supplement above. |
| AUD-429 | E2E realtime suite and visual tests are not executed in CI (frontend/tests/e2e/chat-realtime.spec.ts:21, 24). | P | fixed / missing | Scoped acceptance at 490/512 (was Open (S) at 486/512) | `frontend/tests/e2e/chat-realtime.spec.ts:21` (snapshot, blob `b568a66b29ac`); `.github/workflows/reusable-e2e-tests.yml:420` (snapshot, blob `3d7f580f7641`) | Historical 486/512 remaining action: Obtain a successful run of the existing required live-realtime-visual job bound to the exact reviewed source tree, with full-stand startup, 16/16 realtime passes and the complete authenticated visual matrix passing. Current evidence and its scope limits are in the supplement above. |
| AUD-432 | E2E-live contract tests check spec-file text with regular expressions (docs/audits/AUDIT-2026-10.md:651, citing auth-login-lockout.contract.test.mjs:15-60). The dated scoped follow-on work names behavior-level evidence for lockout, full SSR, and registration (docs/superpowers/plans/2026-11-03-audit-evidence/l6.md:20,33-35); those boundaries define what the regex-only checks fail to establish. | P | partial / partial | Scoped acceptance at 506/512 (was Open (P) at 502/512) | `docs/audits/AUDIT-2026-10.md:651` (snapshot, blob `ce20147fdbee`); `frontend/tests/e2e-live/auth-login-lockout.contract.test.mjs:133` (snapshot, blob `aea09f60fe11`) | Historical 502/512 remaining action: Run the current-source auth-login-lockout.live.spec.ts on desktop and mobile against the owned backend/database; retain named results showing the expected pre-threshold 401s, threshold 423, bounded Retry-After, no rate-limit 429 masking, and cleanup. Run register-double-submit.live.spec.ts on desktop and mobile against the owned real stack; retain named results proving two physical inputs produce exactly one real registration request/account and verified cleanup. Run the production SSR suite with playwright.ssr.config.ts and PRODUCTION_SERVER_E2E=true against the managed production server; retain results for login/register in both locales and the wrong-locale negative. Run the hydration scenarios if that behavior remains in the accepted scope. Status on 2026-11-12: the lockout, double-submit and production SSR parts have current evidence; the hydration spec fails on main and is the open part. See the supplement above. |
| AUD-433 | Fresh-chain intermediate state: notifications has no child partitions and writes fail before migration 202607020001. | U | fixed / sufficient | Scoped acceptance; see decision section | `alembic/versions/202611020000_mvp_baseline.py:31` (snapshot, blob `e4e0679260e8`); `alembic/versions/202611020000_mvp_baseline.py:584` (snapshot, blob `e4e0679260e8`) | No additional action for this finding-specific scope; limitations below remain. |
| AUD-434 | The original AUD-434 entry says that alembic check did not compare server defaults and that push_subscriptions.topics diverged from the model. This review tests that named PostgreSQL JSON default against the model and baseline; it does not broaden the finding to every schema object or database workflow. | P | fixed / sufficient | Scoped acceptance; see decision section | `docs/audits/AUDIT-2026-10.md:653` (snapshot, blob `ce20147fdbee`); `alembic/env.py:199` (snapshot, blob `16edeb9ffd9c`) | No additional action for this finding-specific scope; limitations below remain. |
| AUD-436 | live_stand Windows SID resolution searches whoami through PATH, so Git Bash may select its GNU whoami instead of the native Windows utility. | S | fixed / sufficient | Scoped acceptance; see decision section | `scripts/live_stand.py:584` (snapshot, blob `aa4733565860`); `scripts/live_stand.py:608` (snapshot, blob `aa4733565860`) | No additional action for this finding-specific scope; limitations below remain. |
| AUD-438 | ws-hub /metrics is reachable without authentication, unlike backend and gateway (services/ws-hub/main.go:485). | P | fixed / partial | Scoped acceptance at 510/512 (was Open (S) at 506/512) | `services/ws-hub/pkg/config/config.go:297` (snapshot, blob `718a7c9d736b`); `services/ws-hub/main.go:509` (snapshot, blob `78b12804300a`) | Historical 506/512 remaining action: Run a narrowly scoped check on a policy-enforcing test cluster with the chart from this tree: unauthenticated GET /metrics succeeds from monitoring and is denied from an unselected namespace and public ingress; record rendered chart, policy, CNI and source-tree identity. Current evidence and scope limits are in the 2026-11-17 supplement above. |
| AUD-447 | Токен сброса пароля хранится открытым текстом в dead_letter_jobs (app/services/auth_service.py:166-176). | P | fixed / sufficient | Scoped acceptance; see decision section | `app/services/auth_service.py:170` (snapshot, blob `425cc1317c51`); `app/tasks/email.py:78` (snapshot, blob `972f7b00d40c`) | No additional action for this finding-specific scope; limitations below remain. |
| AUD-450 | Tenant RLS could be bypassed by an ordinary caller setting the user-settable app.bypass_rls GUC to on (latent database-boundary issue), originally cited at alembic/versions/202607230001_multi_tenant_rls.py:156-163. | S | fixed / sufficient | Scoped acceptance; see decision section | `alembic/versions/202611020000_mvp_baseline.py:2681` (snapshot, blob `e4e0679260e8`); `infrastructure/postgres-roles/bootstrap-app-roles.sql:64` (snapshot, blob `fc1c83a10809`) The cited revision `202607230001_multi_tenant_rls.py` is pre-squash (ADR-051); read it with `git show 2eb51a77e^:alembic/versions/202607230001_multi_tenant_rls.py`. | No additional action for this finding-specific scope; limitations below remain. |
| AUD-454 | A race in the chat participant cache can leave a removed participant in the broadcast roster and deliver local WebSocket frames for up to one hour (app/api/ws/connection_manager.py:283-338). | P | fixed / partial | Scoped acceptance at 494/512 (was Open (S) at 490/512) | `app/api/ws/connection_manager.py:313` (snapshot, blob `6d7d7e81322e`); `app/api/ws/connection_manager.py:354` (snapshot, blob `6d7d7e81322e`) | Historical 490/512 remaining action: Run the four skipped source-bound borrowed-session PostgreSQL cases against the owned AUD-363 disposable PostgreSQL fixture and retain their named results. For an end-to-end browser-frame claim, obtain a separate current-source receipt for backend removal through JetStream cache.revoke to Go ws-hub eviction and absence of a subsequent frame; current frontend and Go code do not prove a live subscriber or rollout. Current evidence and its scope limits are in the supplement above. |
| AUD-474 | The live profile CSRF rejection check must not report that no csrf_token remains by deleting the cookie before it is observed; inspect the browser cookie state after the rejected request and before cleanup. | S | partial / partial | Scoped acceptance; see decision section | `frontend/tests/e2e-live/profile-csrf.live.spec.ts:187` (snapshot, blob `ceb50c39816a`); `frontend/tests/e2e-live/profile-csrf.live.spec.ts:202` (snapshot, blob `ceb50c39816a`) | No additional action for this finding-specific scope; limitations below remain. |
| AUD-478 | Configured NATS JetStream consumer settings were not applied, and cache.invalidate replayed the seven-day retained backlog on startup. | P | fixed / partial | Scoped acceptance at 484/512 (was Open at 478/512) | `services/ws-hub/pkg/hub/hub.go:730` (snapshot, blob `da7c6dcbf53c`); `services/ws-hub/pkg/hub/hub.go:1584` (snapshot, blob `da7c6dcbf53c`) | Historical 478/512 remaining action: Run the existing AUD-478 integration case on the snapshot source against real JetStream and inspect ConsumerInfo for both subscriptions, confirming DeliverNew on cache.invalidate, bounded cache.revoke replay, and the configured ack_wait, max_deliver, and inactive_threshold values. Current evidence and its scope limits are in the supplement above. |
| AUD-480 | PR-гейты не покрывают medium/low npm, dev-зависимости и unfixed (Trivy FS) | P | partial / partial | Scoped acceptance at 484/512 (was Open at 478/512) | `docs/audits/AUDIT-2026-10.md:564` (snapshot, blob `ce20147fdbee`); `.github/workflows/reusable-security-audit.yml:535` (snapshot, blob `8082923e1ebb`) | Historical 478/512 remaining action: Resolve the node_modules/frontend/node_modules Trivy scope gap retained from the prior P review, using a pinned Trivy 0.75.0 negative-control fixture with an unfixed HIGH or CRITICAL dependency and verifying that the scan surfaces it and the re-assert gate fails; bind the result to the final source tree. Current evidence and its scope limits are in the supplement above. |
| AUD-482 | The Caddy image resolves Go dependencies during build, has no committed lock, and is outside govulncheck and OSV scanning. | P | fixed / sufficient | Scoped acceptance; see decision section | `services/caddy/Dockerfile:28` (snapshot, blob `8ebb02df163d`); `services/caddy/go.mod:1` (snapshot, blob `5f03608a8324`) | No additional action for this finding-specific scope; limitations below remain. |
| AUD-483 | `sbom.yml` job `Go SBOM`: osv-scanner (Go) runs only on main; 75 open alerts (12 IDs); standard-library findings are based on the `go 1.26.4` directive, per CI reports. | P | partial / stale | Scoped acceptance at 502/512 (was Open (P) at 494/512) | `docs/audits/AUDIT-2026-10.md:567` (snapshot, blob `ce20147fdbee`); `.github/workflows/sbom.yml:90` (snapshot, blob `70c1828f464d`) | Historical 494/512 remaining action: Obtain a completed hosted OSV/stdlib run bound to tree 20d4a080aeb0, retain the scanner result/package identities, and refresh the current-ref alert inventory to reconcile the historical 75 alerts/12 IDs. Confirm whether root go.mod and gen/go/go.mod are within the original Go scan scope; include them in the scan/reconciliation if they are. Current evidence and its scope limits are in the supplement above. |
| AUD-484 | Stale open code-scanning and Dependabot alerts do not reflect current lock files (AUDIT-2026-10 reports 8 Trivy alerts on code-scanning, refs/heads/egorribun). | N | partial / partial | Scoped acceptance at 506/512 (was Open (P) at 502/512) | `docs/audits/AUDIT-2026-10.md:568` (snapshot, blob `ce20147fdbee`); `uv.lock:111` (snapshot, blob `8e1296d8b407`) | Historical 502/512 remaining action: Obtain a Trivy analysis bound to the exact reviewed source SHA/tree and record whether each of IDs 2995-3002 becomes fixed or needs another explicit disposition; preserve the gap that the original audit row omitted IDs unless its original CI artifact supplies them. Requery the current Dependabot alert inventory and compare every relevant open advisory/package version to the exact reviewed lockfiles, then record an item-by-item disposition. The 2026-11-05 Dependabot inventory is historical, not current proof. Status on 2026-11-12: exact-SHA Trivy analyses report 0 results and Dependabot has no open alert, but alerts 2995-3002 are still open on refs/heads/egorribun and need an owner disposition. See the supplement above. |
| AUD-501 | The hidden-tab pause live test must assert that story progress stays frozen during the hidden interval, not merely check the story after returning to the visible tab (AUD-501; frontend/tests/e2e-live/story-viewer-keyboard.live.spec.ts:84, 90-100). | S | fixed / partial | Scoped acceptance at 494/512 (was Open (S) at 490/512) | `frontend/tests/e2e-live/story-viewer-keyboard.live.spec.ts:97` (snapshot, blob `4aebb26ff391`); `frontend/tests/e2e-live/story-viewer-keyboard.live.spec.ts:114` (snapshot, blob `4aebb26ff391`) | Historical 490/512 remaining action: Run the clock-controlled hidden-tab Playwright case against the owned full live stand on the frozen source in both desktop and mobile projects; capture each named result and verify the hidden-visibility negative control executes. Current evidence and its scope limits are in the supplement above. |
| AUD-506 | Temporal used HTTP for JWKS key discovery and the noop authorizer, allowing forged or unauthorized JWTs to reach Temporal operations (services/temporal/config.yaml:100-107). | P | fixed / sufficient | Scoped acceptance; see decision section | `services/temporal/config.yaml:104` (snapshot, blob `f8e130aba3aa`); `services/temporal/entrypoint.sh:36` (snapshot, blob `4c1c5e552e7f`) | No additional action for this finding-specific scope; limitations below remain. |

### AUD-373 — source-bound 1f hosted result

The hosted AUD-373 Kind job is bound to source 1f532f3577d3 (worker/transport/lock Git-blob prefixes 534569d485a1/d50b74517439/8e1296d8b407), proof-script SHA-256 prefix a2721732d7fa, and contract-test SHA-256 prefix 4bef0e32f4bd. A/C/D passed; B failed with sanitized client fields TCP=CONNECTED, STAGE=READ_ALERT, EVENT=EOF, TLS=ERROR. One backend internal_mtls_handshake_rejected event correlated to the same probe and recorded PEER_DID_NOT_RETURN_A_CERTIFICATE, proving server-side rejection telemetry and correlation while the client did not observe the required TLSV13_ALERT_CERTIFICATE_REQUIRED. The diagnostic artifact is 13574360531 (SHA-256 prefix cc6821c2ccd8); the private receipt retains its full digest. B was unmet at this dated result and AUD-373 stayed Open (P); the current supplement above records the later accepted result and its limit. [Hosted AUD-373 Kind job](https://github.com/egorribun/university_ecosystem/actions/runs/42370761376/job/128398210334).

## 25 prior scoped acceptance decisions at the 478/34 checkpoint

### AUD-073 — scoped acceptance

**Original criterion:** White text on sent messages has insufficient contrast on the light violet gradient. The source contract measures adequate normal-text contrast at WCAG AA 4.5:1.

**Evidence:** The real ChatWindow Playwright contrast suite passed 6/6: light and dark desktop/mobile renderings plus the original-gradient and translucent-text negative controls. The source-pinned run took 21.71 seconds on the cached matching Chromium headless shell.

**Source pointers:** `frontend/src/components/messenger/ChatWindow.tsx:746` (snapshot, blob `91c4f11d2b5d`); `frontend/src/styles/tokens/messenger.css:95` (snapshot, blob `2425bc81977c`); `frontend/src/styles/tokens/primitives.css:79` (snapshot, blob `bac31979836f`); `frontend/tests/e2e/sent-bubble-contrast.spec.ts:18` (snapshot, blob `fe5f55db8548`)

**Boundary:** The first full-Chrome launch failed before assertions and is not counted. This proves the named ChatWindow contrast behavior, not the full app, through-Caddy behavior, or all final-source checks.

**Receipt bindings:** run-result SHA-256 prefix 77318B9BB075; verification-summary SHA-256 prefix 67BCA22B153D.

### AUD-245 — scoped acceptance

**Original criterion:** The KSV Trivy ignore entries reported at .trivyignore:17-26 were global, lacked manifest path scope, and had an expired review period.

**Evidence:** The exact Trivy path-scope test passed as part of 13 tests with Trivy 0.75.0; the IaC scanner step also passed. The negative control kept an identical finding visible in a file outside the exception path.

**Source pointers:** `.trivyignore:7` (snapshot, blob `03c6c6fad623`); `.trivyignore.yaml:6` (snapshot, blob `9c12f93dbdca`); `scripts/quality/prove_aud245_trivy_path_scope.py:55` (snapshot, blob `2a7b6d65fb55`); `scripts/quality/prove_aud245_trivy_path_scope.py:183` (snapshot, blob `2a7b6d65fb55`)

**Boundary:** Acceptance is limited to exact path-scoped exceptions and their negative control. This is not a whole-repository vulnerability-clearance claim; unrelated failures in the surrounding Actions run remain separate.

**Receipt bindings:** Source-bound primary report SHA-256 prefix 1862da6b5419.

### AUD-269 — scoped acceptance

**Original criterion:** Reconcile 202603280001 removes approximately 15 hot-path indexes without restoring them.

**Evidence:** The 19-name crosswalk was reconciled as eight identities retained in both schemas, eight approved parent-index additions in the baseline, two HNSW aliases, and the approved lower-email unique-index replacement. The source-matched owned-PG schema-delta suite passed 10/10. A dedicated native PostgreSQL 17.11/pgvector 0.8.7 case passed and observed the current news HNSW tuple 1/1536/16/64; a real 1/1536/8/32 alternate index was rejected. The independent review ACCEPTs this narrow original criterion.

**Source pointers:** `docs/audits/AUDIT-2026-10.md:465` (snapshot, blob `ce20147fdbee`); `alembic/versions/202611020000_mvp_baseline.py:2060` (snapshot, blob `e4e0679260e8`); `alembic/versions/202611020000_mvp_baseline.py:1709` (snapshot, blob `e4e0679260e8`); `alembic/versions/202611020000_mvp_baseline.py:2879` (snapshot, blob `e4e0679260e8`)

**Boundary:** The 19 candidates are not 19 independently lost indexes. The extra 19-row catalog patch was compile-only, so this does not establish indisvalid/indisready/indislive for every mapped row. Raw relation-page bytes were not retained; no performance benchmark, deployed-catalog inspection, or hosted check is claimed. The PostgreSQL proof emitted a pytest record_property/xunit2 compatibility warning; this is not a zero-warning gate result.

**Receipt bindings:** Schema-equivalence receipt SHA-256 prefix 64DAE77AC77D; native HNSW receipt SHA-256 prefix 07295E035D66; independent review SHA-256 prefix B7A45BD5B912.

### AUD-275 — scoped acceptance

**Original criterion:** The historical migration builds indexes on messages and users without CONCURRENTLY while its docstring promises concurrent creation.

**Evidence:** Owned PostgreSQL 17 fresh-schema equivalence/refusal proof passed 10/10. The exact schema-delta and catalog tests passed, including nonempty-schema and populated-pgx refusal controls.

**Source pointers:** `docs/adr/ADR-051-mvp-migration-baseline-squash.md:185` (snapshot, blob `905f99cd4ff5`); `alembic/versions/202611020000_mvp_baseline.py:30` (snapshot, blob `e4e0679260e8`); `alembic/versions/202611020000_mvp_baseline.py:2843` (snapshot, blob `e4e0679260e8`); `alembic/versions/202611020000_mvp_baseline.py:1600` (snapshot, blob `e4e0679260e8`)

**Boundary:** ADR-051 retires the populated pre-squash upgrade criterion. This establishes fresh empty-schema creation/equivalence; it does not claim a populated-table lock measurement or concurrent index build.

**Receipt bindings:** Shared owned-PG receipt SHA-256 prefix 64DAE77AC77D; JUnit SHA-256 prefix 7AF45095C3CF.

### AUD-277 — scoped acceptance

**Original criterion:** The AUDIT-2026-10 entry alleges that the historical migration's permissive USING (true) policy on eight tables prevents tenant isolation. Assess whether that unconditional policy itself bypassed the concurrent restrictive tenant policy; NULL-tenant visibility and the user-settable app.bypass_rls GUC are separate concerns under AUD-360/AUD-450.

**Evidence:** The current canonical baseline has no unconditional `USING (true)` policy on the checked RLS tables. The source-matched owned-PostgreSQL equivalence/catalog run passed 10/10 and included the current catalog assertion.

**Source pointers:** `alembic/versions/202607230001_multi_tenant_rls.py @ historical commit b011221c2:134` (historical, blob `2260227d65fe`); `alembic/versions/202607230001_multi_tenant_rls.py @ historical commit b011221c2:145` (historical, blob `2260227d65fe`); `docs/audits/AUDIT-2026-10.md:473` (snapshot, blob `ce20147fdbee`); `alembic/versions/202611020000_mvp_baseline.py:2641` (snapshot, blob `e4e0679260e8`)

**Boundary:** Acceptance is limited to the current-baseline source closure under ADR-051. The test does not prove that the historical permissive policy bypassed the contemporaneous restrictive tenant predicate, caused an incident, or that any deployed database was exposed.

**Receipt bindings:** Shared owned-PG receipt SHA-256 prefix 64DAE77AC77D; independent review SHA-256 prefix 73BE375A6E99.

### AUD-278 — scoped acceptance

**Original criterion:** The upgrade chain drops the GIN index on events.search_vector and does not leave it restored.

**Evidence:** The actual pre-squash and baseline PostgreSQL statement/catalog comparison passed in the 10/10 owned-PG run and confirms the current baseline contains the events search-vector GIN index.

**Source pointers:** `docs/audits/AUDIT-2026-10.md:474` (snapshot, blob `ce20147fdbee`); `alembic/versions/202611020000_mvp_baseline.py:1531` (snapshot, blob `e4e0679260e8`); `docs/adr/ADR-051-mvp-migration-baseline-squash.md:39` (snapshot, blob `905f99cd4ff5`); `tests/integration/test_mvp_baseline_schema_equivalence.py:920` (snapshot, blob `227683c09284`)

**Boundary:** The finding is accepted for the final fresh-baseline index state only. ADR-051 retires replay of populated historical upgrades; no retry, locking, or deployed performance claim is made.

**Receipt bindings:** Shared owned-PG receipt SHA-256 prefix 64DAE77AC77D.

### AUD-309 — scoped acceptance

**Original criterion:** scripts/live_stand.py subprocess calls lack timeouts and lifecycle lock acquisition can wait indefinitely.

**Evidence:** Source inspection establishes finite subprocess and lifecycle-lock bounds. Named Windows checks passed for a child/grandchild timeout with inherited pipes and for real cross-process lock contention/recovery; the bounded retry control also passed.

**Source pointers:** `scripts/live_stand.py:1302` (snapshot, blob `aa4733565860`); `scripts/live_stand.py:3421` (snapshot, blob `aa4733565860`); `scripts/fast_preflight.py:409` (snapshot, blob `af7aa1f2152a`); `tests/test_live_stand_subprocess_timeouts.py:26` (snapshot, blob `f45186134308`)

**Boundary:** A POSIX-only case was skipped on Windows. The acceptance is for the deterministic host-side bounded-lifecycle criterion, not a deployed service or a claim that a POSIX runtime case executed.

**Receipt bindings:** Primary report SHA-256 prefix e7670b013a87.

### AUD-327 — scoped acceptance

**Original criterion:** The October audit reports that upgrading through historical revision 148642dd1207 fails on a legacy database with users whose role values are uppercase (original citation: alembic/versions/148642dd1207_fix_missing_tables.py:782-794).

**Evidence:** Owned PostgreSQL 17 fresh-schema equivalence/refusal proof passed 10/10. The current baseline models both role-enum labels and refuses to apply over a nonempty existing schema.

**Source pointers:** `docs/audits/AUDIT-2026-10.md:523` (snapshot, blob `ce20147fdbee`); `docs/adr/ADR-051-mvp-migration-baseline-squash.md:39` (snapshot, blob `905f99cd4ff5`); `alembic/versions/202611020000_mvp_baseline.py:77` (snapshot, blob `e4e0679260e8`); `alembic/versions/202611020000_mvp_baseline.py:2843` (snapshot, blob `e4e0679260e8`)

**Boundary:** ADR-051 retires populated legacy-row upgrade coverage. This is a fresh-schema baseline result, not an upgrade of an existing database containing uppercase-role rows.

**Receipt bindings:** Shared owned-PG receipt SHA-256 prefix 64DAE77AC77D.

### AUD-332 — scoped acceptance

**Original criterion:** The October audit marked tests/test_start_docker_live_owner_key_paths.py:170-177 because the when_supported symlink tests created symlinks without checking whether native symlink creation was supported. Scope: gate those test cases on actual symlink capability.

**Evidence:** The native Windows proof job reported 164 passed and two POSIX-only tests deselected. It exercised both original symlink cases, file/directory denial probes, the source census, and the synthetic ungated-test negative control.

**Source pointers:** `tests/symlink_support.py:28` (snapshot, blob `05b184a700fd`); `tests/test_start_docker_live_owner_key_paths.py:172` (snapshot, blob `75c812b698c7`); `tests/test_symlink_privilege_probe_contract.py:189` (snapshot, blob `a5e259d29eb0`); `tests/test_symlink_privilege_probe_contract.py:270` (snapshot, blob `a5e259d29eb0`)

**Boundary:** This is scoped native-Windows test-setup evidence. The POSIX-only cases were not executed; no full CI or unrelated Windows-proof claim follows.

**Receipt bindings:** Source-bound primary report SHA-256 prefix 23ECEEF1CD03.

### AUD-348 — scoped acceptance

**Original criterion:** AUDIT-2026-10.md:544: Upgrade 148642dd1207 removes Spotify tokens from users without transferring them. The dated reconciliation narrows the remaining historical loss case to an existing spotify_integrations row that blocks backfill before the legacy user columns are dropped.

**Evidence:** The 10/10 owned-PostgreSQL statement/catalog comparison confirms the fresh baseline creates the Spotify integration table directly and matches the pinned pre-squash endpoint except for approved additions.

**Source pointers:** `docs/audits/AUDIT-2026-10.md:544` (snapshot, blob `ce20147fdbee`); `docs/audits/AUDIT-2026-10-30-reconciliation.md:369` (snapshot, blob `6c8637f0bb3d`); `alembic/versions/148642dd1207_fix_missing_tables.py:870` (historical, blob `d762c45c9248`); `docs/adr/ADR-051-mvp-migration-baseline-squash.md:57` (snapshot, blob `905f99cd4ff5`)

**Boundary:** ADR-051 retires the populated historical token-backfill requirement. No claim is made that existing Spotify token rows were transferred or repaired.

**Receipt bindings:** Shared owned-PG receipt SHA-256 prefix 64DAE77AC77D.

### AUD-350 — scoped acceptance

**Original criterion:** The historical 202603280001 migration changes stored_events.created_at to TIMESTAMPTZ by altering the existing column, rewriting the outbox table.

**Evidence:** The 10/10 owned-PostgreSQL schema-equivalence/refusal run passed, and the named `test_aud350_stored_events_postgres_precision_roundtrip_is_equivalent` also passed on PostgreSQL. The latter checks timezone-aware instants and microsecond precision across the baseline schemas.

**Source pointers:** `docs/audits/AUDIT-2026-10.md:546` (snapshot, blob `ce20147fdbee`); `alembic/versions/202603280001_reconcile_post_uuid_migration_drift.py:622` (historical, blob `f71934a46e83`); `alembic/versions/202611020000_mvp_baseline.py:30` (snapshot, blob `e4e0679260e8`); `alembic/versions/202611020000_mvp_baseline.py:708` (snapshot, blob `e4e0679260e8`)

**Boundary:** ADR-051 retires populated historical TIMESTAMPTZ rewrite coverage. No populated-table rewrite, lock-duration, or production-row conversion claim is made; a separate test in the shared batch is not used to broaden this disposition.

**Receipt bindings:** Schema-equivalence receipt SHA-256 prefix 64DAE77AC77D; direct roundtrip JUnit SHA-256 prefix 9ACD5FF6EB8D.

### AUD-380 — scoped acceptance

**Original criterion:** The October audit says .semgrep.yml claims Semgrep runs in CI, but no Semgrep scanner job exists (.semgrep.yml:20-21).

**Evidence:** The frozen source now contains the promised Semgrep scanner invocation, raw-result validation, and a blocking aggregate dependency, so the original missing-job criterion is addressed.

**Source pointers:** `docs/audits/AUDIT-2026-10.md:599` (snapshot, blob `ce20147fdbee`); `.semgrep.yml:1` (snapshot, blob `94a21ff83822`); `.github/workflows/ci.yml:1053` (snapshot, blob `f6ecac56cbf6`); `.github/workflows/ci.yml:4781` (snapshot, blob `f6ecac56cbf6`)

**Boundary:** This is a source-level job-presence acceptance only. The cited hosted Matrix cancelled before a semgrep-sast job; no clean Semgrep scan or current SAST clearance is claimed.

**Receipt bindings:** Primary report SHA-256 prefix 596b51e6998f.

### AUD-392 — scoped acceptance

**Original criterion:** The original AUD-392 entry says HIBP leaked-password screening is off by default and not required in production (docs/audits/AUDIT-2026-10.md:611). Its merged companion says password-policy defaults are weaker than a reasonable minimum and are not overridden in production (line 734). The fix scope is deployed-default HIBP screening with explicit production disable rejected, plus stronger password defaults; it does not require live HIBP service availability.

**Evidence:** A fresh source-pinned serial run passed all 80 named cases across six modules with zero skips. It covers deployed staging/production HIBP defaults, rejection of deployed explicit-disable settings, clean/breached/error policy, and password-policy controls.

**Source pointers:** `docs/audits/AUDIT-2026-10.md:611` (snapshot, blob `ce20147fdbee`); `docs/audits/AUDIT-2026-10.md:734` (snapshot, blob `ce20147fdbee`); `docs/audits/AUDIT-2026-10-30-reconciliation.md:85` (snapshot, blob `6c8637f0bb3d`); `docs/audits/AUDIT-2026-11-01-review.md:309` (snapshot, blob `fca2b2a37fb2`)

**Boundary:** External HIBP transport was mocked and SQLite was used in the harness. This proves configuration and enforcement paths, not live HIBP availability.

**Receipt bindings:** Summary SHA-256 prefix BF8C9EE6A592; JUnit SHA-256 prefix 01F689DF55F4; independent review SHA-256 prefix 59971D08FEBC.

### AUD-393 — scoped acceptance

**Original criterion:** The specific migration alembic/versions/202602010004_drop_legacy_columns.py (originally cited at lines 117-140) swallows DDL errors and mutates module state.

**Evidence:** The source-matched 10/10 owned-PostgreSQL schema-equivalence run passed its exact statement/catalog assertions and existing-schema refusal controls. In the active baseline, the historical migration is absent and DDL is emitted directly without the old swallowed-error/module-state pattern.

**Source pointers:** `docs/audits/AUDIT-2026-10.md:612` (snapshot, blob `ce20147fdbee`); `docs/adr/ADR-051-mvp-migration-baseline-squash.md:39` (snapshot, blob `905f99cd4ff5`); `docs/adr/ADR-051-mvp-migration-baseline-squash.md:84` (snapshot, blob `905f99cd4ff5`); `alembic/versions/202611020000_mvp_baseline.py:2794` (snapshot, blob `e4e0679260e8`)

**Boundary:** Acceptance is within ADR-051 fresh-baseline scope. No populated historical upgrade or hosted final-source check is claimed.

**Receipt bindings:** Shared owned-PG receipt SHA-256 prefix 64DAE77AC77D.

### AUD-414 — scoped acceptance

**Original criterion:** The Rust crypto APIs accept scrypt N=1 and PBKDF2 iterations=1.

**Evidence:** The native Rust run reported 12 unit and 24 native integration tests passed. The direct public-API boundary tests reject scrypt N=1 and PBKDF2 iterations=1 below the accepted floors.

**Source pointers:** `docs/audits/AUDIT-2026-10.md:633` (snapshot, blob `ce20147fdbee`); `frontend/rust-crypto/src/lib.rs:65` (snapshot, blob `b13a1e4e61dd`); `frontend/rust-crypto/src/lib.rs:172` (snapshot, blob `b13a1e4e61dd`); `frontend/rust-crypto/src/tests.rs:57` (snapshot, blob `1dca50a16c3f`)

**Boundary:** One rustc linker notice was recorded; no zero-warning-gate result is claimed. The narrow criterion does not extend to WASM/browser error mapping.

**Receipt bindings:** Result SHA-256 prefix E3E17AB59762; output-log SHA-256 prefix 425C085D89FE.

### AUD-422 — scoped acceptance

**Original criterion:** `CONFIGURATION.md` documented only 95 of 290 typed Settings fields and omitted environment variables read outside `Settings`.

**Evidence:** The integrated configuration inventory now documents all 290 typed Settings fields and the environment reads outside `Settings`. The three named contract modules passed 24/24 on the integrated source; the independent source review passed.

**Source pointers:** `CONFIGURATION.md`; `tests/test_configuration_settings_inventory.py`; `tests/test_configuration_reference.py`; `tests/test_configuration_outside_settings_drift.py`.

**Boundary:** This accepts the documentation and inventory-contract criterion. It does not establish runtime behavior for every deployment environment, secret delivery, or hosted checks for later source changes.

**Receipt bindings:** Root integration receipt SHA-256 prefix `f924988bb3b7`; actual-main focused test receipt SHA-256 prefix `4487e9069793` (24/24, source pins unchanged); independent review recorded in the integration receipt.

### AUD-423 — scoped acceptance

**Original criterion:** Documented numbers, paths and defaults in README, SECURITY, DEPLOY and AGENTS disagreed with source-of-truth configuration and behavior.

**Evidence:** The integrated source/doc updates were followed by an actual-main serial regression run: 118 tests plus six subtests passed; JUnit reported 124 test cases, zero failures/errors/skips, and no warnings summary. All 137 pinned paths matched the run’s source tree `aa5777f68db6` before and after. A later test-fixture-only update at tree `ea381c19bda1` switched the ephemeral Argon2 test password to a CSPRNG value; no rerun on that later fixture version is claimed.

**Source pointers:** `README.md`; `README.ru.md`; `SECURITY.md`; `AGENTS.md`; `docs/DEPLOY.md`; `docs/DEPLOY.en.md`; `app/auth/security.py`; `tests/test_docs_source_alignment_static.py`; `tests/test_argon2id_variant_enforcement.py`.

**Boundary:** This accepts the documented source-alignment criterion for the updated surfaces and named regression checks. It does not establish every deployment value, a production-account inventory, full Tier-0 coverage, hosted required checks, or deployment state.

**Receipt bindings:** Root integration receipt SHA-256 prefix `8416c228788a`; actual-main regression receipt SHA-256 prefix `4585d7b71080` (118 tests plus 6 subtests, source pins stable).

### AUD-433 — scoped acceptance

**Original criterion:** Fresh-chain intermediate state: notifications has no child partitions and writes fail before migration 202607020001.

**Evidence:** The sole selected owned-PostgreSQL test passed from candidate SHA-256 prefix 5201F72D9641: the fresh baseline had the 26 notification children, accepted a routed write, and the rollback-only no-child control failed with SQLSTATE 23514.

**Source pointers:** `alembic/versions/202611020000_mvp_baseline.py:31` (snapshot, blob `e4e0679260e8`); `alembic/versions/202611020000_mvp_baseline.py:584` (snapshot, blob `e4e0679260e8`); `alembic/versions/202611020000_mvp_baseline.py:2488` (snapshot, blob `e4e0679260e8`); `tests/integration/test_aud433_notifications_baseline_partition.py:130` (snapshot, blob `2b4805a78cc6`)

**Boundary:** This is a fresh-chain migration case only, not a hosted required-check or deployed-cluster result. The executed copy differed from the frozen test only by a formatting line-wrap; assertions and SQL matched.

**Receipt bindings:** Owned-PostgreSQL receipt SHA-256 prefix CEDF6CB4643B; JUnit SHA-256 prefix 044E09A26805 Current indexed test source at tree `13693bbf3d16` has Git blob `2b4805a78cc6`..

### AUD-434 — scoped acceptance

**Original criterion:** The original AUD-434 entry says that alembic check did not compare server defaults and that push_subscriptions.topics diverged from the model. This review tests that named PostgreSQL JSON default against the model and baseline; it does not broaden the finding to every schema object or database workflow.

**Evidence:** The named PostgreSQL 17 case passed 1/1: a deliberate JSON server-default change was detected by Alembic as `modify_default`, then restoration returned the baseline to a clean check. The independent review accepts only the original default-comparison criterion.

**Source pointers:** `docs/audits/AUDIT-2026-10.md:653` (snapshot, blob `ce20147fdbee`); `alembic/env.py:199` (snapshot, blob `16edeb9ffd9c`); `alembic/env.py:208` (snapshot, blob `16edeb9ffd9c`); `app/core/db/alembic_json_server_defaults.py:44` (snapshot, blob `5275eb138295`)

**Boundary:** A separate 19-case unit JUnit has pytest exit 1 because the selected file-wide 100% coverage threshold failed; those cases are not represented as a global or file-wide coverage pass. Active floors and required checks remain unchanged.

**Receipt bindings:** Primary report SHA-256 prefix B865A7A9A16F; independent review SHA-256 prefix 08B1DD466AFE.

### AUD-436 — scoped acceptance

**Original criterion:** live_stand Windows SID resolution searches whoami through PATH, so Git Bash may select its GNU whoami instead of the native Windows utility.

**Evidence:** The named native-Windows test passed within the 164-pass proof job: with Git Bash ahead of System32 on PATH, the resolver still selects native System32 `whoami.exe` and returns the expected SID. A separate bounded native collector corroborates the path shadow.

**Source pointers:** `scripts/live_stand.py:584` (snapshot, blob `aa4733565860`); `scripts/live_stand.py:608` (snapshot, blob `aa4733565860`); `tests/test_start_docker_live_stand_state_root.py:423` (snapshot, blob `cbc022ba685c`); `.github/workflows/ci.yml:1337` (snapshot, blob `f6ecac56cbf6`)

**Boundary:** The whole `live_stand.py` file differs from the hosted run; acceptance is limited to the exact resolver functions/test bodies pinned to this tree. It is not a full-file or full-CI pass.

**Receipt bindings:** Primary report SHA-256 prefix EA65D1510C9D.

### AUD-447 — scoped acceptance

**Original criterion:** A password-reset token could be stored in plaintext in `dead_letter_jobs`.

**Evidence:** On the documented never-deployed snapshot, the corrected persistence regression passed 6/6 in committed-then-fresh-session SQLite checks. Malformed JSON, duplicate keys, and hash mismatch across dedup/replay leave no plaintext marker; identity/retry controls stayed stable and no message was published. Independent review ACCEPTs the criterion-specific scope.

**Source pointers:** `app/services/auth_service.py:170` (snapshot, blob `425cc1317c51`); `app/tasks/email.py:78` (snapshot, blob `972f7b00d40c`); `app/core/nats_broker.py:591` (snapshot, blob `45ab3fe9ee65`); `app/workers/dead_letter_queue.py:344` (snapshot, blob `02ce0856f0bc`)

**Boundary:** The platform was never deployed, so a production-data inventory is not required for this disposition. The run used in-memory SQLite, not PostgreSQL; it does not establish an all-status sweep, exact tombstone bytes, token-echo error redaction by itself, or hosted-check evidence.

**Receipt bindings:** SQLite summary SHA-256 prefix 767A1DDD604F; output SHA-256 prefix 4706AFAF18F6; independent review SHA-256 prefix 800EF471F1F3.

### AUD-450 — scoped acceptance

**Original criterion:** Tenant RLS could be bypassed by an ordinary caller setting the user-settable app.bypass_rls GUC to on (latent database-boundary issue), originally cited at alembic/versions/202607230001_multi_tenant_rls.py:156-163.

**Evidence:** The source-pinned owned-PostgreSQL run passed 3/3: an ordinary role could not expose another tenant or NULL-tenant rows by setting the user-controlled GUC; the dedicated authorized bypass-role member saw all rows; and rollback cleared the transaction-local GUC on the same backend. Independent review ACCEPTs this criterion.

**Source pointers:** `alembic/versions/202611020000_mvp_baseline.py:2681` (snapshot, blob `e4e0679260e8`); `infrastructure/postgres-roles/bootstrap-app-roles.sql:64` (snapshot, blob `fc1c83a10809`); `app/core/db/listeners.py:30` (snapshot, blob `1c8f7a90d673`); `tests/integration/test_aud277_360_450_tenant_rls_postgres.py:263` (snapshot, blob `d788eea37046`)

**Boundary:** The disposable PG17 container was loopback-only and removed. The ephemeral host-port number was not retained; the fixture validated a numeric port. This does not broaden AUD-277 historical policy-causality claims.

**Receipt bindings:** Runtime receipt SHA-256 prefix CDF36D99CA01; JUnit SHA-256 prefix 4199586572E9; independent review SHA-256 prefix 2C159B15BC1D.

### AUD-474 — scoped acceptance

**Original criterion:** The live profile CSRF rejection check must not report that no csrf_token remains by deleting the cookie before it is observed; inspect the browser cookie state after the rejected request and before cleanup.

**Evidence:** The corrected oracle observes cookie state after each 403 and before cleanup, with a Set-Cookie negative control. Four Chromium cases passed on byte-identical candidate files and two Node contract cases passed again on exact current index tree 13693; the three source files match the recorded SHA-256 prefix pins. Root ACCEPTs the original finding-specific test-oracle criterion.

**Source pointers:** `frontend/tests/e2e-live/profile-csrf.live.spec.ts` (SHA-256 prefix `e0fe23a98d71`); `frontend/tests/e2e-live/profile-csrf.contract.test.mjs` (SHA-256 prefix `109f7147a315440d9aef6934c813f35e6ac06db7dac73fa77a1ecdf645e3bd4`); `frontend/tests/e2e-live/profile-csrf-observation.contract.test.mjs` (SHA-256 prefix `71a8fd74fa6f`)

**Boundary:** Responses are synthetic. No full live stand, real backend, or end-to-end profile flow is claimed. The result is not a whole-frontend or overall CI acceptance.

**Receipt bindings:** Final source tree 13693bbf3d16; Node receipt SHA-256 prefix D8CDEE48038A; Chromium proof receipt SHA-256 prefix A69D2E7CD597; source SHA-256 prefix pins: live spec E0FE23A98D71, Node contract 109F7147A315440D9AEF6934C813F35E6AC06DB7DAC73FA77A1ECDF645E3BD4, observation contract 71A8FD74FA6F.

### AUD-482 — scoped acceptance

**Original criterion:** The Caddy image resolves Go dependencies during build, has no committed lock, and is outside govulncheck and OSV scanning.

**Evidence:** The committed Caddy module graph is consumed readonly by the build and included in hosted Go/OSV scanner scope. The Caddy module scan, exact OSV result validation, and exact manifest/license negative guards passed. OSV evaluated 166 packages and reported three module-level go-jose findings covered by finite current dispositions.

**Source pointers:** `services/caddy/Dockerfile:28` (snapshot, blob `8ebb02df163d`); `services/caddy/go.mod:1` (snapshot, blob `5f03608a8324`); `services/caddy/go.sum:1` (snapshot, blob `ad41ab132a87`); `.github/workflows/reusable-security-audit.yml:1013` (snapshot, blob `8082923e1ebb`)

**Boundary:** Acceptance is limited to the missing-lock/scanner-scope criterion. The existing advisories remain explicitly disposed; no zero-vulnerability or deployed-runtime claim is made.

**Receipt bindings:** Primary report SHA-256 prefix 4D200BC71C7D; independent review SHA-256 prefix 9D29CA600CE1.

### AUD-506 — scoped acceptance

**Original criterion:** Temporal used HTTP for JWKS key discovery and the noop authorizer, allowing forged or unauthorized JWTs to reach Temporal operations (services/temporal/config.yaml:100-107).

**Evidence:** The actual token producer and file-processor permission flow passed: a product-minted `default:write` token started the real workflow and the worker processed it. Missing, forged, wrong-audience, and valid-signature/no-permission controls were denied.

**Source pointers:** `services/temporal/config.yaml:104` (snapshot, blob `f8e130aba3aa`); `services/temporal/entrypoint.sh:36` (snapshot, blob `4c1c5e552e7f`); `docker-compose.yml:725` (snapshot, blob `27317a338a64`); `docker-compose.full.yml:1409` (snapshot, blob `03da01e15c1a`)

**Boundary:** This is a scoped producer/consumer runtime proof, not full Temporal or hosted CI acceptance. No token value is published.

**Receipt bindings:** Primary report SHA-256 prefix A3A0D6A126DD; independent review SHA-256 prefix D07B8B5E4E73.

## AUD-384 — original causal finding retracted as a false positive

**Original criterion:** the nightly Slack send step allegedly could not read the env value referenced by its own step-level `if` condition.

**Finding:** pinned GitHub documentation permits the step-level env context in `steps.if`, and the immutable runner merges step env before evaluating the condition. The original same-step-env causal allegation is therefore retracted. This does not establish current live Slack delivery; the separate output-gate rewrite remains a distinct source change. No test result is claimed for the unexecuted candidate cases.

**Source pointers:** `docs/audits/AUDIT-2026-10.md:603` (snapshot, blob `ce20147fdbee`); `.github/workflows/nightly-full-gate.yml:1078` (snapshot, blob `d4a5c83ea53d`); `.github/workflows/nightly-full-gate.yml:1189` (snapshot, blob `9dab5164445a`); `.github/workflows/nightly-full-gate.yml:1202` (snapshot, blob `9dab5164445a`)

**Receipt binding:** primary report SHA-256 prefix FDD5E074D527.

## Dated scope and continuation (510/2; superseded)

The current decision set contains 57 criterion-specific scoped acceptances plus the separate AUD-384 false-positive retraction: **510 / 512 (99.6%) accepted or resolved, with 2 open**. The 1S / 1P / 0U / 0N complement is listed in the [current reconciliation](AUDIT-2026-10-30-reconciliation.md#current-2-finding-reconciliation--2026-11-17). The 506/6 and 502/10 checkpoints remain dated history. The prior 494/18, 490/22, 486/26, 485/27, 484/28, 478/34 and 476/36 checkpoints remain dated history. The earlier 24 scope additions after 478/34 and the later decisions are limited to the explicit evidence and boundaries recorded in their supplements; they do not establish behavior beyond those cases.

AUD-269's current schema/HNSW results do not establish query performance or a deployed catalog; the expanded candidate flags are not actual execution. AUD-474's synthetic browser oracle does not establish a real backend or full live stand. Git object IDs and SHA-256 public prefixes are shown as abbreviated identifiers; exact bindings remain in private evidence inputs. The package retains the existing 78 required context/app pairs, blocking CodeQL, hooks, quality thresholds, active baselines and disposition matching rules. No passing scanner, full-source check set, hosted all-green run, merge, deployment, or release readiness is claimed.
