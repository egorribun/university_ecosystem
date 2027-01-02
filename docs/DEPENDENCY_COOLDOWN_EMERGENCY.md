# Dependency Cooldown Emergency Procedure

Routine PyPI releases must remain outside the seven-day maturity window. Use this
procedure only when a confirmed advisory requires a fixed release sooner. It keeps
the Dependabot security alert visible immediately; do not enable auto-merge for the
resulting pull request.

Dependabot security updates are this sole immediate-security path: the seven-day
`cooldown` in `.github/dependabot.yml` delays version updates only, so every
routine update keeps the maturity window.

## Required approval record

Before changing the lockfile, open a normal PR that records all of the following:

- advisory ID (CVE/GHSA/OSV)
- exact package
- fixed version
- normal PR
- security reviewer
- normal test/vulnerability-gate evidence

The security reviewer must approve the targeted exception before it is merged.

## Targeted lock regeneration

Run this command only after the record above is complete, substituting the affected
package name exactly once:

```shell
uv lock --upgrade-package "<package>" --exclude-newer-package "<package>=false"
```

Then run:

```shell
uv lock --check
```

Then, review the `uv.lock` diff and confirm it contains only the named package's
security fix and the expected cooldown metadata. Run the normal test and
vulnerability gates, attach the evidence to the normal PR, and obtain the
security reviewer approval.

For ordinary regeneration, use `uv lock`. Never use the broad `uv lock --upgrade`
command. The targeted command above is the default package-specific cooldown
exception; an explicitly approved exact-release timestamp cutoff may be used
instead when recorded below and preserved in both project and lock metadata.

## Prohibited bypasses

Do not use `--exclude-newer false`.

Do not use `UV_EXCLUDE_NEWER=false`.

Do not use `Semgrep suppression`.

Do not use `SKIP=semgrep-docker`.

Do not use `--no-verify`.

## Owner-approved Rust exception, 2026-10-12

The owner approved only Ammonia `4.2.3` in PR
[#1306](https://github.com/egorribun/university_ecosystem/pull/1306), addressing
[RUSTSEC-2021-0157](https://rustsec.org/advisories/RUSTSEC-2021-0157.html).
The approval covers the seven-day release-age requirement for the Ammonia
version/checksum entries in `frontend/wasm-sanitizer/Cargo.lock` and
`frontend/wasm-sanitizer/fuzz/Cargo.lock`. Version `4.2.3` reaches seven days on
2026-10-18 at 06:27:36 UTC; the exception then expires.

This decision does not change routine cooldown rules, Cargo Deny configuration,
vulnerability gates, tests, or the ordinary PR flow. Sanitizer tests, the WASM
rebuild/provenance checks, and required CI must still pass on the updated source.
The owner is the approving reviewer; approval does not substitute for that
validation evidence.

Closure (historical): expired as scheduled on 2026-10-18 at 06:27:36 UTC after Ammonia `4.2.3` completed the seven-day maturity period; retained as history, not an active permission.

## Owner-approved Rclone exception, 2026-10-14

The owner approved only `rclone/rclone:1.75.2` for the backup upload image in
PR [#1306](https://github.com/egorribun/university_ecosystem/pull/1306). The
[official changelog](https://rclone.org/changelog/#v1-75-2-2026-10-09) identifies
Go security fixes including CVE-2026-78660 and CVE-2026-97031. The exception
covers only the seven-day release-age requirement for this version and its
verified manifest digest in `charts/university-ecosystem/values.yaml`.
It expires on 2026-10-16 at 11:03:19 UTC, seven days after the release.

The backup command remains an S3-client `mkdir` followed by `copyto`; the
reviewed Helm renders differ only in the upload image. No deployment, new
secret disposition, advisory waiver or merge bypass is authorized by this
decision. Ordinary hooks, vulnerability and backup compatibility checks,
78 required contexts and blocking CodeQL remain required on the final source.

Closure (historical): expired as scheduled on 2026-10-16 at 11:03:19 UTC after `rclone/rclone:1.75.2` completed the seven-day maturity period; retained as history, not an active permission.

## Owner-approved Certifi exception, 2026-10-20

The owner approved only certifi `2026.10.19` in the existing normal PR
[#1306](https://github.com/egorribun/university_ecosystem/pull/1306), addressing
[GHSA-6q48-6c7w-9gw2](https://github.com/certifi/python-certifi/security/advisories/GHSA-6q48-6c7w-9gw2).
The owner is the approving security reviewer. The fixed release removes the
affected emSign trust anchor; no TLS verification or advisory gate is disabled.

The exact version constraint and package-specific cutoff
`2026-10-20T02:24:17Z` admit this release without admitting subsequent uploads.
The global seven-day maturity policy and every other package remain unchanged.
The exception covers the matching certifi version and artifact hashes in
`uv.lock` and `security/detect-secrets-requirements.txt`. It expires on
2026-10-27 at 02:24:17 UTC, after both release artifacts have matured.
Remove the cutoff and replace the temporary exact pin with the security floor
through a reviewed, targeted lock refresh at that point.

For this exact approved release, use pinned uv 0.12.23 and the recorded
persistent cutoff with `uv lock --upgrade-package "certifi==2026.10.19"`,
then `uv lock --check`. Review the `uv.lock` diff: only certifi, its exact
manifest constraint and its package cutoff may change. The temporary hosted
generation step restores the checked-in lock before the normal lock gate;
a generated candidate is not a passing checked-in-source validation.
Final-source lock consistency, scanner integrity, tests and vulnerability
checks remain required. No baseline edit, new false-positive disposition,
advisory waiver, merge or deployment is authorized by this exception.

The bounded generation was executed on source `dd27830a` in
[run 39494503454](https://github.com/egorribun/university_ecosystem/actions/runs/39494503454),
job 118875905694. The candidate passes `uv lock --check`; all other 229 package
records remain unchanged. The original lock was restored and the ordinary
checked-in lock gate correctly refused it. The reviewed generated diff is
integrated by the follow-up, which removes the temporary generator. This
records generation provenance, not a passing final-source security gate.

Closure, 2026-11-02: this exception is closed. It expired at 2026-10-27 02:24:17 UTC.
The temporary exact pin and its package cutoff were removed, and the durable
security floor is `certifi>=2026.10.19` in `pyproject.toml`. A targeted refresh with
`uv lock --upgrade-package certifi` under pinned uv 0.12.23 resolves `certifi`
2026.10.23. Its wheel (uploaded 2026-10-23 11:36:14 UTC, digest prefix `e9b54de7`)
and sdist (uploaded 2026-10-23 11:36:16 UTC, digest prefix `a9895e6e`) were both
uploaded more than seven days before 2026-11-02, so the routine policy admits them
without an exception. `security/detect-secrets-requirements.txt` carries the same
version and digests, and its contract test reads the wheel digest from `uv.lock`.
No advisory waiver, scanner disposition, baseline edit or merge is part of this
closure. The ordinary lock, test and vulnerability gates remain required on the
final source.

## Owner-approved Pillow exception, 2026-10-20

At 21:57 UTC the owner separately approved Pillow `13.0.0`, the direct major
range change to `>=13.0.0,<14`, and its exact-release cooldown exception in
normal PR [#1306](https://github.com/egorribun/university_ecosystem/pull/1306).
The owner is the approving security reviewer. The current Pillow 12.3.0 gate
reports CVE-2026-112395, CVE-2026-112397, CVE-2026-112400,
CVE-2026-112403, CVE-2026-112404, CVE-2026-112895, CVE-2026-112896,
CVE-2026-112897 and CVE-2026-112899.
[Upstream 13.0.0 release](https://github.com/python-pillow/Pillow/releases/tag/13.0.0)
and [release notes](https://github.com/python-pillow/Pillow/blob/13.0.0/docs/releasenotes/13.0.0.rst)
describe the security and compatibility changes.

Only Pillow receives the additional cutoff `2026-10-16T22:18:10Z` and exact
constraint `pillow==13.0.0`. The targeted command is
`uv lock --upgrade-package "pillow==13.0.0"`, with pinned uv 0.12.23.
The certifi exception, global seven-day policy and all unrelated constraints
remain unchanged. Remove the Pillow cutoff and review the temporary exact pin
after 2026-10-23 at 22:18:10 UTC, once the admitted artifacts have matured.

The temporary existing-job generator fetches bounded HTTPS release metadata
from PyPI without redirects. It validates each generated artifact's URL, digest,
size, non-yanked status and upload time against that inventory and the cutoff.
Whole-lock comparison permits only the Pillow package, its cutoff/constraint
and the root project's direct Pillow requirement metadata. The generated diff
is limited to 128 KiB. The original lock is restored before the normal
`uv lock --check`; that checked-in gate must remain failing until the reviewed
candidate is integrated. Artifact records are not authored manually.

Real AVIF tests exercise both explicitly selected native and external handlers
with RGB/RGBA inputs; real Pillow-only RGBA/LA thumbnail tests check transparency
and lossy color fidelity. They do not prove plugin-absent startup, deployment,
or every image format. Existing privacy, image-budget and upload regressions,
ordinary hooks, final-source lock consistency and vulnerability gates remain
required. At this preparation checkpoint the new lock and real-codec results
are not yet verified. No advisory waiver, scanner disposition, baseline edit,
merge or deployment is authorized by this exception.

The hosted generator on source `19509334`,
[run 39505978632](https://github.com/egorribun/university_ecosystem/actions/runs/39505978632),
job 118914878260, validates the source distribution and 47 wheels against PyPI.
Merge checkout `fc5b468231e3f9ff8b693679f344cdfae83ad121` has the same tree
`66babb04edf7b7e1ccb3072306016db51fe64541`. Candidate lock checking and the
whole-lock scope guard pass; the restored original lock then fails normally.
The reviewed 131-line diff is integrated and the temporary generator removed.
Final-source compatibility and vulnerability checks remain required.

The initial metadata guard rejected sub-millisecond precision: authoritative
PyPI time `22:18:09.718711Z` versus generated `22:18:09.718Z`.
Pinned [uv 0.12.23 stores milliseconds](https://github.com/astral-sh/uv/blob/0.12.23/crates/uv-distribution-types/src/file.rs#L56).
The corrected comparison uses exact millisecond truncation, not a tolerance;
the unmodified raw PyPI timestamp still must meet the original cutoff.
Both the observed truncation and distinct-millisecond rejection controls pass
inside the successful generator. No upload-time boundary was relaxed.

Closure (historical): matured at 2026-10-23T22:18:10Z and closed in the 2026-11-03 routine Python cooldown cleanup below (temporary cutoff and exact constraint removed; durable floor `pillow>=13.0.0,<14` retained).

## Owner-approved Go exception, 2026-10-21

The owner approved a narrowly scoped exception to the seven-day cooldown for
Go 1.26.10, the fixed release for GO-2026-6809 (CVE-2026-111943), and fuzz-toolchain
Go 1.27.3. The exception covers only those compiler pins and their corresponding
official Go container images. The multi-platform index digests are:

- alpine3.24: `sha256:9ce231b28998b32e116927c61aa5c406183061d4f3f2d61b292c88e7f6bdf7ca`
- bookworm: `sha256:fe3da92a5cb2881e4aa75e625cb0b7c50571632fb4cf340cbe53e6ccdcffdd51`

These image indexes were verified against docker-library/repo-info commit
01a4608bd03cd0733af707340902e3308f7b2e76 (2026-10-21 08:01:24 UTC).
See the [official advisory](https://github.com/golang/vulndb/blob/e0bad56276e98711a598adbab976de7cd914013a/data/reports/GO-2026-6809.yaml),
[alpine record](https://github.com/docker-library/repo-info/blob/01a4608bd03cd0733af707340902e3308f7b2e76/repos/golang/remote/1.26.10-alpine3.24.md),
and [bookworm record](https://github.com/docker-library/repo-info/blob/01a4608bd03cd0733af707340902e3308f7b2e76/repos/golang/remote/1.26.10-bookworm.md).

The seven-day policy for all other releases remains unchanged. No module or
dependency requirements, go.mod/go.sum, scanner policy or dispositions,
suppressions, baseline, hooks, required contexts, merge, or deployment are part
of this approval. Ordinary security, test, and hosted gates remain required.

Closure (historical): matured after seven days and superseded by the 2026-11-11 Go `1.26.11` / `1.27.4` update below; retained as history, not an active permission.

## Owner-approved Virtualenv exception, 2026-10-21

At 22:44 UTC the owner approved only virtualenv `21.14.9`, replacing
`21.14.7` in the existing normal PR
[#1306](https://github.com/egorribun/university_ecosystem/pull/1306), for
[GHSA-c978-59m8-c77v](https://github.com/github/advisory-database/blob/4661ff0468dac85b4c01cd8f7ae4f1c50858a278/advisories/github-reviewed/2026/10/GHSA-c978-59m8-c77v/GHSA-c978-59m8-c77v.json).
The owner is the approving security reviewer. The
[official fix](https://github.com/pypa/virtualenv/pull/3417) shipped in
[21.14.9](https://github.com/pypa/virtualenv/releases/tag/21.14.9).
The project keeps this dependency in development tooling, not runtime requirements.

Only virtualenv receives the artifact cutoff `2026-10-17T16:09:43Z`,
the temporary exact constraint `virtualenv==21.14.9`, and the durable dev
floor `virtualenv>=21.14.9`. The wheel and source archive were uploaded
at 16:09:40.584Z and 16:09:42.345Z respectively; the GitHub release was
published at 16:09:47Z, a distinct timestamp. The cutoff is bounded to the
verified artifacts, not the later advisory publication date. Review removal
of the cutoff and temporary exact constraint after 2026-10-24 16:09:43 UTC;
retain the patched security floor. Certifi/Pillow exceptions and the routine
seven-day policy remain unchanged. A newer virtualenv release is not authorized.

The candidate package stanza is cross-checked against two immutable public
lockfiles: [ConfigUpdater](https://github.com/pyscaffold/configupdater/blob/c93003797846da216e2f333d11133200b96b2d91/uv.lock)
and [starknet-crypto-py](https://github.com/tradeparadex/starknet-crypto-py/blob/df220aac5f532c983bddddbd19c304de10e334f9/poetry.lock).
Its transitive requirements are unchanged. A temporary bounded existing-job
verification checks all artifact URLs, digests, sizes, non-yanked status and
upload times against bounded non-redirected official PyPI metadata. It then
runs pinned uv 0.12.23 with
`uv lock --upgrade-package "virtualenv==21.14.9"` and rejects any difference
from the reviewed lock. The original lock is always restored before the
ordinary `uv lock --check`; the temporary verification step is removed after
successful hosted verification. This records the required procedure, not a
claim that generation, installation or audit has already succeeded.

Normal hash-verified installation, final-source lock consistency, regression
and vulnerability gates still apply. No GHSA allowance, scanner disposition,
baseline edit, global cutoff change, merge or deployment is authorized.
Upgrading virtualenv does not repair previously generated environment scripts;
affected existing environments require recreation with patched tooling before
use. The known trigger requires later execution of a generated POSIX launcher
under an attacker-influenced destination path; this is not a claim of compromise.

Closure (historical): matured at 2026-10-24T16:09:43Z and closed in the 2026-11-03 routine Python cooldown cleanup below (temporary cutoff and exact constraint removed; durable floor `virtualenv>=21.14.13` retained).

## Owner-approved ctutils exception, 2026-10-23

The owner approved only `ctutils 0.4.4` in PR
[#1343](https://github.com/egorribun/university_ecosystem/pull/1343), addressing
[RUSTSEC-2026-0385](https://github.com/rustsec/advisory-db/blob/main/crates/ctutils/RUSTSEC-2026-0385.md).
The approved checksum is the exact value in the four lock records, verified
against the [official release metadata](https://crates.io/api/v1/crates/ctutils/0.4.4).
Approval covers only the version/checksum records in `native/rust_ext/Cargo.lock`,
`native/rust_ext/fuzz/Cargo.lock`, `frontend/rust-crypto/Cargo.lock` and
`frontend/rust-crypto/fuzz/Cargo.lock`. It expires when the release reaches seven
days on 2026-10-30 at 01:04:28.877964 UTC.

The owner is the approving reviewer. Independent private candidate checks passed
with cargo-audit 0.22.2 across the seven SBOM lockfiles and cargo-deny 0.20.2 across
the three production crates. The audit results were retained only as console
evidence, not raw JSON reports. These checks do not establish compilation or
final-source CI. All ordinary tests, WASM provenance, vulnerability gates, hooks
and required contexts remain mandatory; no advisory waiver or scanner exception
is authorized.

Closure (historical): expired as scheduled on 2026-10-30 at 01:04:28.877964 UTC after `ctutils 0.4.4` completed the seven-day maturity period; retained as history, not an active permission.

## Owner-approved Brotli exception, 2026-10-23

For PR [#1343](https://github.com/egorribun/university_ecosystem/pull/1343), the owner approved a package-specific artifact cutoff of `2026-10-22T14:00:13Z` for `brotli` `1.2.1`, addressing `PYSEC-2026-4322` / `CVE-2026-111497`. The temporary constraint is `brotli==1.2.1`; retain the durable floor `brotli>=1.2.1,<2`. The artifact cutoff and temporary exact constraint expire at `2026-10-29T14:00:13Z`; review and remove the temporary cutoff and pin at that time while retaining the patched floor. See [Brotli 1.2.1 on PyPI](https://pypi.org/project/brotli/1.2.1/).

This approval is limited to the named package and cutoff. The routine seven-day policy for other releases remains unchanged. It does not authorize a global `exclude-newer` change, advisory suppression, scanner disposition, baseline edit, hook or required-context change, or workflow identity. This record does not claim lock generation, installation, vulnerability audit, final-source validation, hosted checks, or release success; the ordinary dependency and security gates remain required. See the [current policy checkpoint](https://github.com/egorribun/university_ecosystem/blob/d8891684fd0ac32f9e2512001c792d2712695375/docs/superpowers/plans/STATUS.md#owner-approved-scanner-and-brotli-boundaries-2026-10-23) (historical section, permalink at d8891684f).

Closure (historical): matured at 2026-10-29T14:00:13Z and closed in the 2026-11-03 routine Python cooldown cleanup below (temporary cutoff and exact constraint removed; durable floor `brotli>=1.2.1,<2` retained).

## Owner-approved body-parser exception, 2026-10-24

The owner explicitly approved a package-specific seven-day cooldown exception
for only `body-parser 1.20.9` in the ongoing normal PR
[#1343](https://github.com/egorribun/university_ecosystem/pull/1343), addressing
GHSA-27r3-jxmh-p828 / CVE-2026-111181. The owner is the approving security
reviewer. The exception covers only the existing development-tooling transitive
record in `frontend/package-lock.json`: version, resolved URL and integrity
for `node_modules/body-parser`, from 1.20.8 to exactly 1.20.9. Its parent Express
range already accepts this patch; no direct application dependency is introduced.

The bounded scratch generator succeeded in
[run 40045867045, job 120727506876](https://github.com/egorribun/university_ecosystem/actions/runs/40045867045/job/120727506876).
It verified the official npm publication timestamp
`2026-10-22T11:38:27.889Z`, the archive URL and both SHA-512/SHA-1 digests.
This differs from the upstream GitHub release timestamp
`2026-10-22T11:33:51Z`. The exact-release exception expires at
`2026-10-29T11:38:27.889Z`, seven days after the verified npm publication.

Generation used declared npm 11.17.0 on Node 24.21.0, isolated empty npm
configuration files and a token-free subprocess environment. Install-time
lifecycle scripts were disabled. Resolution happened only in a bounded scratch
mirror; the checked-in source was never modified. Whole-lock comparison and
the bounded diff verified that only the three approved artifact fields changed.
Source merge checkout `be3f679854de377e82578b2dea7a6f45ca594287` and source
commit `3de6d3d33a0ad497c718f5f02a5f5d580d52d068` have the identical tree
`1953a557b5782953dfe7be5b908601656945ea76`.

The original lock SHA-256 was
`d042e0f9e15b2cd2cb229b4a5e99184f67b4c6b1308895190024d976afd051d0`;
the reviewed npm-generated candidate is
`c9abaad83f2316b792825f61040290c2f5dcb950af683dc1cfef7a461983c0f6`.
The follow-up integrates that exact candidate and removes the body-parser
generator. The ordinary audit correctly failed against the untouched original
lock, also reporting Zod and Undici findings; candidate generation is not
evidence that the updated source passes the full audit.

No other package receives a cooldown exception. The existing npm configuration,
normal dependency installation and audit commands remain unchanged. This
approval does not cover Zod, Puppeteer, Undici, any advisory allowance, scanner
disposition, baseline, hook, required context, merge or deployment. Normal
lock consistency, tests, vulnerability gates and all required hosted checks
remain mandatory on the final source.

Closure (historical): expired as scheduled at `2026-10-29T11:38:27.889Z` after `body-parser 1.20.9` completed the seven-day maturity period; retained as history, not an active permission.

## Owner-approved Caddy Alpine Brotli exception, 2026-10-24

The owner separately approved only `brotli-libs=1.2.1-r0` from the official
Alpine 3.23 repositories in PR
[#1343](https://github.com/egorribun/university_ecosystem/pull/1343), addressing
CVE-2026-111497. The owner is the approving security reviewer. This is distinct
from the earlier PyPI Brotli exception; no other package or release is admitted.

The source-bound failure is
[run 40049236347, job 120738976897](https://github.com/egorribun/university_ecosystem/actions/runs/40049236347/job/120738976897)
for source `772a17927a1aa0cc89ff974d46e669d56b3bccd7`: Trivy identifies
Alpine 3.23.6, installed `brotli-libs 1.2.0-r0`, fixed `1.2.1-r0`, and HIGH
CVE-2026-111497. Alpine's
[3.23 security upgrade](https://github.com/alpinelinux/aports/commit/613a63bfdea80e8e7ab904805c95e19beedbcde3)
and [security annotation](https://github.com/alpinelinux/aports/blob/06a99b3e1a170b721212a85927391fdd26128460/main/brotli/APKBUILD)
identify that exact fix. Git commit dates are not APK publication timestamps;
binary repository availability and package maturity are not established by them.

The exception expires no later than `2026-10-31T02:00:00Z`. This is a finite
administrative boundary, not a claim that the APK reaches seven days then.
Before that boundary, review authoritative package publication evidence and
record maturity or seek a new specific owner decision if it remains unproven.
Expiration does not authorize a vulnerable rollback or a broader exception.

The only runtime dependency change is the exact package added to the existing
version-pinned `apk add` list. Both image digests, Caddy/xcaddy/plugin/Go module
pins, Alpine repository configuration and APK signature verification remain
unchanged. A normal hosted build must obtain the exact signed package or fail.
The existing Caddy image-scan job then checks the installed version and records
the Alpine release/repositories in a bounded, read-only, network-disabled
container without mounts or supplied credentials. The ordinary Trivy scan
remains blocking and unchanged. The three smoke workflows that directly run
unmodified upstream Caddy images retain their existing digest pins; this
custom-runtime fix does not establish that those CI-only images are patched.

At this preparation checkpoint, the updated image has not been built or scanned;
APK availability, installed-version proof, compatibility tests and final-source
hosted checks remain pending. This exception authorizes no image push,
deployment, merge, advisory waiver, scanner disposition, baseline or hook change,
new required context, or global cooldown-policy change.

Closure (historical): the administrative boundary `2026-10-31T02:00:00Z` passed after `brotli-libs=1.2.1-r0` matured and passed hosted Caddy Trivy verification (recorded below); retained as an ordinary reproducibility pin, not an active permission.

## Routine Undici repair (no exception), 2026-10-24

Undici `8.12.2` repairs GHSA-xjj6-f33q-929c, GHSA-4qv8-2p9j-2685 and
GHSA-f72v-6w45-q472 in the existing development-tooling dependency. The
[official release](https://github.com/nodejs/undici/releases/tag/v8.12.2)
identifies the fixes. No cooldown exception is requested or applied.

The bounded hosted generator succeeded in
[run 40053749654, job 120752636880](https://github.com/egorribun/university_ecosystem/actions/runs/40053749654/job/120752636880).
All ten guard tests passed before generation. Official npm metadata records
publication at `2026-10-15T15:05:34.415Z`; the release reached seven days on
`2026-10-22T15:05:34.415Z`. Both the pinned npm 11.17.0 tool archive and the
Undici archive passed publication-age and SHA-512/SHA-1 verification.
The npm 11.17.0 release was published on `2026-06-11T18:42:34.887Z`.

Generation ran on Node 24.21.0 with declared npm 11.17.0, using a six-minute
operation deadline, bounded archive downloads, zero transport retries and
disabled lifecycle scripts. Resolution took place only in an isolated scratch
mirror with a token-free subprocess environment. The checkout remained
unchanged. Whole-lock comparison and the bounded emitted patch permit only
`version`, `resolved` and `integrity` for `node_modules/undici`, from 8.11.0
to 8.12.2; the integrated body-parser 1.20.9 fix and every other record remain
unchanged. The existing manifest override and normal seven-day policy are
unchanged.

Source commit `f70570f3` and merge checkout `5a64a37f` have the same tree.
The follow-up replays the exact npm-generated patch, verifies both complete
lock digests against the emitted evidence, and removes the completed temporary
generator, its tests, steps and exact temporary protected-path entries.
The separately protected React Compiler artifact probe is retained.

This proves bounded candidate generation, not a passing final-source audit.
The later compiler-probe tests intentionally failed against their unimplemented
stub; the normal installation and audit steps did not execute in this job.
The read-only advisory diagnostic still reported the original Undici and Zod
findings. Normal lock consistency, compatibility tests, vulnerability checks
and all required hosted gates remain mandatory after integration. No advisory
waiver, scanner disposition, baseline change, global cooldown change, merge or
deployment is authorized by this routine repair.

## Caddy runtime evidence and smoke-wiring follow-up, 2026-10-24

The earlier preparation-only statements above describe their recorded source,
not the later result. On source `8db323bc`,
[custom Caddy job 120757133521](https://github.com/egorribun/university_ecosystem/actions/runs/40055175068/job/120757133521)
successfully built the image, verified installed `brotli-libs=1.2.1-r0` in
the bounded offline container, and passed the blocking Trivy scan.
This does not certify every later source or all upstream Caddy images.

The smoke follow-up configures visual-audit, admin-smoke-monitoring and
unauthenticated-routes-smoke to build that same project Dockerfile at their
exact checkout SHA instead of running the unmodified upstream runtime directly.
Both base digests and all package/module pins remain unchanged. Builds load a
local image and do not push; runtime inherits UID 100:101 and uses an
unprivileged HTTP listener on 8080. Browser, backend and SSR origins agree.
Generated public routing config uses RUNNER_TEMP with mode 0444 and a read-only
bind. Explicit matching JWT_ISSUER supplies the pre-existing production-SSR
configuration prerequisite without disabling issuer or signature checks.

The three contract cases failed on the previous source before its Contract job
was cancelled. The full new workflow builds/startup/browser checks remain
unverified at integration. The unauthenticated lane is PR-triggered;
visual/admin remain manual and their exact-source runtime results are not
inferred from source review or unrelated jobs. No trigger, permissions,
timeout budget, advisory waiver or release/deployment authorization is added.
The original finite Brotli exception and its expiry are unchanged.

## Exact Caddy curl/libcurl exception, 2026-10-27

The owner authorized the early security update to exactly `curl=8.23.0-r0`
and `libcurl=8.23.0-r0` in `services/caddy/Dockerfile` for PR #1343, with
matching startup-contract expectations. Other package and image pins and the
general seven-day cooldown remain unchanged. No publication-age or expiry
timestamp is inferred from this decision.

This authorization does not establish a passing build, installed-version
check, compatibility test or Trivy result; those checks remain mandatory for
the final source. The earlier finite Brotli exception remains separate. See
[ADR-047](adr/ADR-047-risk-based-quality-policy.md#exact-caddy-dependency-cooldown)
for the bounded owner decision.

Closure (historical): `curl=8.23.0-r0` and `libcurl=8.23.0-r0` completed the seven-day maturity period and remain as ordinary reproducibility pins; retained as history, not an active permission.

## Routine Python cooldown cleanup, 2026-11-03

The pyasn1 0.6.5-only age exception approved by egorribun on 2026-11-02
covered CVE-2026-119194, CVE-2026-119195, CVE-2026-119196 and
CVE-2026-119197. Its fixed artifact cutoff was 2026-10-27T06:32:50Z;
the ordinary seven-day window reaches that cutoff at
2026-11-03T06:32:50Z. The cutoff did not implement a native UV expiry field:
after that boundary it could not admit an upload earlier than the normal rule.

This cleanup must not be applied before that UTC boundary. It removes the
package-specific UV cutoffs and temporary exact constraints for pyasn1,
Pillow, virtualenv and Brotli. The other three recorded maturity boundaries
were 2026-10-23T22:18:10Z, 2026-10-24T16:09:43Z and
2026-10-29T14:00:13Z respectively. Historical approvals above are retained as
history, not active permissions.

The durable floors remain pyasn1>=0.6.5,<0.7 and brotli>=1.2.1,<2 in UV
constraints, pillow>=13.0.0,<14 in production dependencies, and
virtualenv>=21.14.13 in development dependencies. The ordinary global seven-day
policy applies to every package. The isolated pre-commit hook's exact tooling
pins are retained for reproducibility; they are not cooldown exemptions.

On 2026-11-03 after the boundary, pinned uv0.12.23 regenerated the lock
without package upgrades and passed `uv lock --check` against source
`31e5c01e`. All 236 package records, including versions, sources and artifact
hashes, remain unchanged. Only the four expired cutoff entries and four
temporary exact constraints were removed. Resolution reused the authentic UV
cache offline, including existing http-ece metadata and verified static pyvips
metadata. No project application, tests, package installation or native build
was run.

This establishes lock consistency, not hosted test, vulnerability-scan or
release readiness. All ordinary advisory checks and required CI remain blocking.

## Exact Go security exception, 2026-11-11

For PR #1380, owner egorribun explicitly approved early adoption of Go 1.26.11
for the primary toolchain and Go 1.27.4 for fuzzing, including the corresponding
official Alpine 3.24 and Bookworm images. Both releases were published on
2026-11-10 and had not completed the normal seven-day maturity period.
The exception is limited to these versions; the global maturity rule remains.

[GO-2026-6859](https://pkg.go.dev/vuln/GO-2026-6859), also tracked as
CVE-2026-97054, reports a net/http HTTP/1 response-header race involving
MaxBytesReader. The official advisory fixes the affected Go 1.26 and 1.27
branches in these releases. The previous PR source's govulncheck found reachable
symbols with Go 1.26.10. This does not establish exploitation or exposure of a
live deployment.

The update changes compiler and image pins, their exact contract expectations,
and one separately owner-approved public-integrity disposition. Go module
minimum versions and dependency graphs remain unchanged. The ordinary tests,
vulnerability checks, immutable image verification and all final-source hosted
checks remain required. No advisory suppression, scanner bypass, merge or
deployment is authorized by this exception.

Closure (historical): Go `1.26.11` and fuzz-toolchain Go `1.27.4` completed the seven-day maturity period on 2026-11-17 and remain as ordinary reproducibility pins; retained as history, not an active permission.

## Exact Alpine OpenSSL security exception, 2026-11-24

For PR [#1578](https://github.com/egorribun/university_ecosystem/pull/1578), owner
egorribun explicitly approved early adoption of the Alpine 3.23 packages
`libcrypto3=3.5.9-r1` and `libssl3=3.5.9-r1` in the Caddy runtime stage
(`services/caddy/Dockerfile`). The release came from aports commit
[bf5c3035](https://github.com/alpinelinux/aports/commit/bf5c30350a8ee29ad0729a34057f8c8f6e213916),
committed on 2026-11-23 at 20:51:08 UTC. Its seven-day maturity period ends on
2026-11-30 at 20:51:08 UTC; the exception then expires.

That commit adds the security patches for CVE-2026-107496, CVE-2026-88822,
CVE-2026-88823, CVE-2026-95691 and CVE-2026-95692. Alpine also removed
`3.5.9-r0` from the `v3.23/main` index, so the previous exact pins no longer
resolve and every Caddy build fails. This does not establish exploitation or
exposure of a live deployment.

The exception is limited to these two package versions and their exact contract
expectations. The Caddy base image digest, the other APK pins and the global
maturity rule remain unchanged. The ordinary tests, vulnerability checks,
immutable image verification and all final-source hosted checks remain
required. No advisory suppression, scanner bypass, merge or deployment is
authorized by this exception.

The exception expired as scheduled on 2026-11-30 at 20:51:08 UTC, when both
packages completed the ordinary seven-day maturity period. On 2026-12-01
Alpine replaced them in the index; the next OpenSSL entry records the new
owner-approved pins. This entry is history, not an active permission.

## Exact cross-spawn security exception, 2026-12-01

For PR [#1765](https://github.com/egorribun/university_ecosystem/pull/1765), owner
egorribun explicitly approved early adoption of exactly `cross-spawn 7.1.2` on
2026-12-01. The owner is the approving security reviewer.
[GHSA-ghv9-86vm-4v8m](https://github.com/advisories/GHSA-ghv9-86vm-4v8m)
(CVE-2026-137199, critical) reports command injection on Windows when
`cross-spawn` 7.0.0–7.0.6 runs batch files. It was published on 2026-12-01 at
02:58:48 UTC, and from then on the blocking npm audit failed for every PR.
Version 7.1.0 fixes it, 7.1.1 also fixes the high-severity GHSA-w3gc-668g-rf8f,
and 7.1.2 restores `%~dp0` for batch files found in `PATH`. The official npm
publication of 7.1.2 is `2026-11-29T03:57:00.653Z`, so the exception expires at
`2026-12-06T03:57:00.653Z`.

The exception covers only the development-tooling record
`node_modules/cross-spawn` in `frontend/package-lock.json` and
`package-lock.json`: version, resolved URL and integrity move from 7.0.6 to
7.1.2. The frontend override `"cross-spawn": "7.1.2"` is needed because
`@hey-api/shared` pins 7.0.6 exactly; every other parent range already accepts
7.1.2. The dependency list and engines are unchanged. `npm install
--package-lock-only` accepts both locks unchanged, and the lock-only npm audit
of the frontend reports 0 advisories at every severity.

The same PR also applies routine fixes for advisories published the same day.
They are older than seven days and need no exception: minimatch 11.0.8
(GHSA-cf2h-pxjq-68xw), ws 8.23.0 through an `rxdb` override (GHSA-37g9-w4hg-h9qr)
and terser 5.51.4 (GHSA-6jpm-p5cq-9q44).

No other package receives a cooldown exception, and the npm configuration,
audit commands and global maturity rule remain unchanged. No advisory
suppression, scanner bypass, merge or deployment is authorized by this
exception. All required hosted checks remain mandatory on the final source.

Closure, 2026-12-06: this exception is closed. The exception expired as
scheduled at `2026-12-06T03:57:00.653Z`, when cross-spawn 7.1.2 completed the
ordinary seven-day maturity period. The 7.1.2 records in
`frontend/package-lock.json` and `package-lock.json` remain unchanged. The
frontend override `"cross-spawn": "7.1.2"` also remains, because
`@hey-api/shared` 0.5.0 still pins 7.0.6 exactly; it is now an ordinary
security override, not a cooldown exception. This entry is history, not an
active permission.

## Exact Alpine OpenSSL and apk-tools exception, 2026-12-01

On 2026-12-01 Alpine replaced the Caddy runtime pins in the `v3.23/main`
index. OpenSSL moved to `3.5.10-r0` in aports commit
[ca300c84](https://github.com/alpinelinux/aports/commit/ca300c84a59), committed
at 15:32:57 UTC as a security upgrade. apk-tools moved to `3.0.11-r0` in commit
[f55bf0e3](https://github.com/alpinelinux/aports/commit/f55bf0e39c), committed
at 12:36:00 UTC. The index no longer offers `3.5.9-r1` or `3.0.9-r0`, so every
Caddy build failed. For PR
[#1765](https://github.com/egorribun/university_ecosystem/pull/1765), owner
egorribun explicitly approved early adoption of exactly
`libcrypto3=3.5.10-r0`, `libssl3=3.5.10-r0`, `libapk=3.0.11-r0` and
`apk-tools=3.0.11-r0` in `services/caddy/Dockerfile`, with matching contract
expectations. The exceptions expire after seven days, on 2026-12-08 at
12:36:00 UTC (apk-tools) and 15:32:57 UTC (OpenSSL).

OpenSSL 3.5.10 is an upstream security patch release; its most severe fix is
rated Low. This does not establish exploitation or exposure of a live
deployment.

On 2026-12-01 the owner extended the OpenSSL part of this exception to the
frontend runtime stage (`frontend.Dockerfile`, Alpine 3.24). The required
frontend Trivy scan reported HIGH CVE-2026-124709 for the base image's
`libcrypto3`/`libssl3` 3.5.8-r0. Its fixed `3.5.9-r2` had already left the
`v3.24/main` index, which offers only `3.5.10-r0`, committed at 15:27:55 UTC.
The frontend therefore pins exactly `libcrypto3=3.5.10-r0` and
`libssl3=3.5.10-r0`; that exception expires on 2026-12-08 at 15:27:55 UTC. The
node base image digest and the other frontend APK pins are unchanged. The Caddy base image digest, the zlib backport, the other APK pins
and the global maturity rule remain unchanged. No advisory suppression,
scanner bypass, merge or deployment is authorized by this exception.

Closure, 2026-12-08: this exception is closed. All three exact-package windows
expired as scheduled on 2026-12-08: Caddy `libapk`/`apk-tools=3.0.11-r0` at
`12:36:00 UTC`, frontend `libcrypto3`/`libssl3=3.5.10-r0` at `15:27:55 UTC`,
and Caddy `libcrypto3`/`libssl3=3.5.10-r0` at `15:32:57 UTC`. The exact APK
pins remain in `services/caddy/Dockerfile` and `frontend.Dockerfile` as
ordinary reproducibility pins; no source change is required. This entry is
history, not an active permission.

## Exact semver security exception, 2026-12-01

CVE-2026-140095 (GHSA-3qgw-g8j9-rcg4) reports super-quadratic backtracking in
`semver.Version` before 3.1.3. It was published on 2026-11-30 at 22:15 UTC, and
the vulnerability gate rejects the locked 3.1.0. The package is a transitive
dependency of the OpenFeature flagd provider. For PR #1765, owner egorribun
explicitly approved early adoption of exactly `semver 3.1.3` on 2026-12-01.

`pyproject.toml` and `uv.lock` record a fixed cutoff,
`exclude-newer-package = { semver = "2026-11-26T09:59:27Z" }`. It admits the
3.1.3 wheel (uploaded at 09:59:24.707Z) and sdist (09:59:26.013Z) but not the
later 3.2.0. They also record a temporary `semver==3.1.3` constraint and the
durable floor `semver>=3.1.3,<4`. Pinned uv 0.12.23 resolved the lock from the
existing cache metadata without building any package. The only package change
is semver 3.1.0 to 3.1.3, and `uv lock --check` passes. After the seven-day
window reaches the cutoff at 2026-12-03T09:59:27Z, remove the cutoff and the
temporary exact constraint and keep the floor. No other package receives an
exception.

Closure, 2026-12-03: this exception is closed. After the boundary, the fixed
cutoff and the temporary `semver==3.1.3` constraint were removed from
`pyproject.toml` and `uv.lock`; the durable floor `semver>=3.1.3,<4` remains.
Pinned uv 0.12.23 re-locked from the existing cache offline without package
upgrades, and `uv lock --check` passes. All 236 package records remain
unchanged, and the lock still resolves semver 3.1.3, which the ordinary
seven-day cooldown now admits. This entry is history, not an active permission.

## Exact busybox security exception, 2026-12-03

CVE-2026-140044 (HIGH in the required Trivy image scans) reports that the
BusyBox `httpd` OpenRC service started without `-h` or `-u`, so it served its
working directory (`/` at boot) as root. Alpine fixed it by setting an explicit
document root and user. The fixed revision differs per branch: `1.37.0-r31` on
3.23 in aports commit
[8c52e018](https://github.com/alpinelinux/aports/commit/8c52e01869b),
committed on 2026-12-01 at 09:54:00 UTC, and `1.37.0-r32` on 3.24 in commit
[b52cea3a](https://github.com/alpinelinux/aports/commit/b52cea3aa82), committed
at 09:54:04 UTC. Neither image runs `httpd` or OpenRC, so this does not
establish exploitation or exposure of a live deployment.

On 2026-12-02 the Trivy image scans of PR
[#1777](https://github.com/egorribun/university_ecosystem/pull/1777) failed for
`busybox`, `busybox-binsh` and `ssl_client` in two runtime images:

- Caddy (`services/caddy/Dockerfile`, Alpine 3.23): installed `1.37.0-r30`,
  fixed in `1.37.0-r31`;
- frontend (`frontend.Dockerfile`, Alpine 3.24): installed `1.37.0-r31`, fixed
  in `1.37.0-r32`.

On 2026-12-03 owner egorribun explicitly approved early adoption of the BusyBox
fix for PR #1777. The runtime `apk add` of each image now pins all three
packages exactly: `1.37.0-r31` in Caddy and `1.37.0-r32` in the frontend, with
matching contract expectations. The `v3.23/main` index does not offer `-r32`,
so Caddy cannot share the frontend revision. The base image digests, the zlib
backport, the other APK pins and the global maturity rule remain unchanged. The
exception expires when the releases complete the seven-day maturity period: on
2026-12-08 at 09:54:00 UTC (Caddy) and 09:54:04 UTC (frontend).

On 2026-12-03 a local build of the Caddy runtime from this source upgraded all
three packages from `1.37.0-r30` to `1.37.0-r31`, and `apk info -v` in the
built image reported `1.37.0-r31`. On the pinned frontend base image,
`apk add --simulate` resolved `1.37.0-r32` from `v3.24/main`. This is not a
hosted Trivy result. The required image scans, the offline Caddy package check
and all final-source hosted checks remain mandatory. No advisory suppression,
`.trivyignore` entry, scanner bypass, merge or deployment is authorized by
this exception.

Closure procedure:

1. Until 2026-12-08 09:54:04 UTC, keep these exact revisions. If Alpine removes
   one from its index first, the build fails closed. Record a new
   owner-approved entry for any replacement instead of unpinning.
2. After that time both releases are mature. The exact pins remain as ordinary
   reproducibility pins, like the other runtime APK pins; no source change is
   required.
3. Append a closing paragraph to this entry that records the expiry, as for the
   2026-11-24 OpenSSL exception, and update the early-exception tracking in
   `docs/superpowers/plans/STATUS.md`. Confirm on the then-current
   source that the frontend and Caddy Trivy image scans report no
   CVE-2026-140044 finding.

Closure, 2026-12-08: this exception is closed. Both releases completed the
ordinary seven-day maturity period as scheduled on 2026-12-08: Caddy
`1.37.0-r31` at `09:54:00 UTC` and frontend `1.37.0-r32` at `09:54:04 UTC`.
The exact `busybox`, `busybox-binsh` and `ssl_client` pins remain in
`services/caddy/Dockerfile` and `frontend.Dockerfile` as ordinary
reproducibility pins; no source change is required. The required frontend and
Caddy Trivy image scans remain blocking on the current source with no
CVE-2026-140044 finding. This entry is history, not an active permission.

## Exact minimatch security exception, 2026-12-05

[GHSA-3924-r96c-gp9w](https://github.com/advisories/GHSA-3924-r96c-gp9w) (low)
affects `minimatch` 11.0.6 through 11.0.9; 11.0.10 fixes it. It was published
on 2026-12-04 at 21:52 UTC, and from then on the required check "Security
Audit / Node.js Dependency Audit" failed in its step "Block moderate and low
npm advisories" for the locked 11.0.8. On 2026-12-05 owner egorribun explicitly
approved early adoption of exactly `minimatch 11.0.10` as an emergency
exception to the cooldown. The owner is the approving security reviewer. The
official npm publication of 11.0.10 is `2026-11-30T19:39:15.988Z`, and
`frontend/.npmrc` keeps `min-release-age=7`, so the exception expires at
`2026-12-07T19:39:15.988Z`.

The exception covers only the development-tooling minimatch engine of the
frontend. In `frontend/package.json` the devDependency pin and the
`minimatch@>=10` override move from 11.0.8 to 11.0.10, and so does the
dependency of the repository-owned adapter
`frontend/scripts/minimatch-3-compat/package.json`. In
`frontend/package-lock.json` the root devDependency, the adapter dependency and
the version, resolved URL and integrity of `node_modules/minimatch` move to
11.0.10. The registry metadata of 11.0.10 keeps the dependency list
(`brace-expansion ^5.0.12`, `@isaacs/nonrecursive-glob-match ^1.1.0`), license
and engines of 11.0.8, and the two eslint-plugin minimatch 3 links still
resolve to the adapter. The npm sanitizer projections of the SafeHtml
Semgrep row do not select minimatch, so their companion digests and the
disposition records 451 and 494 are unchanged.

No other package receives a cooldown exception, and the npm configuration,
audit commands and global maturity rule remain unchanged. No advisory
suppression, scanner bypass, merge or deployment is authorized by this
exception. All required hosted checks remain mandatory on the final source.

Closure procedure: after `2026-12-07T19:39:15.988Z` the release is mature and
the exact pins remain as ordinary reproducibility pins; no source change is
required. Close the exception with a docs-only change that appends a closing
paragraph to this entry and updates the early-exception tracking in
`docs/superpowers/plans/STATUS.md`.

Closure, 2026-12-08: this exception is closed. It expired as scheduled at
`2026-12-07T19:39:15.988Z`, when `minimatch 11.0.10` completed the ordinary
seven-day maturity period under `min-release-age=7`. The exact 11.0.10 pin,
override and adapter records remain in `frontend/package.json`,
`frontend/scripts/minimatch-3-compat/package.json` and
`frontend/package-lock.json` as ordinary reproducibility pins; no source
change is required. This entry is history, not an active permission.

## Exact serde_json security exception, 2026-12-07

[RUSTSEC-2026-0649](https://rustsec.org/advisories/RUSTSEC-2026-0649) and
[RUSTSEC-2026-0650](https://rustsec.org/advisories/RUSTSEC-2026-0650), both
dated 2026-12-06, affect `serde_json` before 1.0.157; 1.0.157 fixes both. From
their publication the required Cargo Deny checks and the vulnerability gate for
`native/rust_ext`, `frontend/rust-crypto` and `frontend/wasm-sanitizer` failed
for the locked 1.0.151. On 2026-12-07 owner egorribun explicitly approved early
adoption of exactly `serde_json 1.0.157` as an emergency exception to the
cooldown. The owner is the approving security reviewer. The
[official release metadata](https://crates.io/api/v1/crates/serde_json/1.0.157)
gives the publication time `2026-12-07T03:08:15.108030Z`, so the exception
expires at `2026-12-14T03:08:15.108030Z`.

The exception covers only the version/checksum records of `serde_json` in
`frontend/rust-crypto/Cargo.lock` and `frontend/wasm-sanitizer/Cargo.lock`; the
approved checksum is the exact value in those records, verified against the
release metadata. The fuzz lockfiles do not contain `serde_json`. The registry
metadata of 1.0.157 keeps the license, `rust-version` and non-optional
dependency list of 1.0.151; it adds only the optional `foldhash` dependency,
which no crate here enables, so the `dependencies` lists of the lock records
are unchanged.

`native/rust_ext/Cargo.lock` initially stayed on `serde_json` 1.0.151 on
2026-12-07 because in that crate `serde_json` arrives only through the
dev-dependency bench harness (`criterion` → `serde_json`), is not linked into
the extension module, and with 1.0.157 the required Rust Native Optimizer
Regression Gate rejected `batch_detect_conflicts/500` in runs 47822411977 and
47827798309. On 2026-12-07 the owner approved restoring the exact 1.0.151 lock
record under a temporary advisory exception for `RUSTSEC-2026-0649` and
`RUSTSEC-2026-0650`; see the
[ADR-047 record](adr/ADR-047-risk-based-quality-policy.md#native-rust_ext-keeps-serde_json-10151-under-an-exact-cargo-audit-allowlist-owner-approved-2026-12-07).

Extension, 2026-12-08: following publication of
[RUSTSEC-2026-0659](https://rustsec.org/advisories/RUSTSEC-2026-0659) (also
affecting `serde_json` before 1.0.157), owner egorribun explicitly approved
extending the exact `serde_json 1.0.157` cooldown exception to
`native/rust_ext/Cargo.lock` (using the same verified version and checksum as
the two WASM lockfiles) and retiring the temporary advisory exceptions in
`native/rust_ext/deny.toml` (`ignore = []`) and `security/audit-allowlist.yaml`
(`cargo.advisories = []`). The cooldown expiry for `serde_json 1.0.157` across
all three lockfiles remains `2026-12-14T03:08:15.108030Z`.

No other crate receives a cooldown exception, and the global maturity rule
remains unchanged. The yanked `pin-project-lite` 0.2.17 stays locked: Cargo
Deny reports it as a warning, and its successor 0.2.19 is taken only after it
matures. No advisory suppression, scanner bypass, merge or deployment is
authorized by this exception. All required hosted checks remain mandatory on
the final source.

Closure procedure: after `2026-12-14T03:08:15.108030Z` the release is mature
and the exact lock records remain as ordinary reproducibility pins; no source
change is required. Close the exception with a docs-only change that appends a
closing paragraph to this entry and updates the early-exception tracking in
`docs/superpowers/plans/STATUS.md`.

Closure, 2026-12-14: this exception is closed. It expired as scheduled at
`2026-12-14T03:08:15.108030Z`, when `serde_json 1.0.157` completed the ordinary
seven-day maturity period; the official release metadata still lists the
version as not yanked with the checksum recorded in the lock files. The exact
`serde_json 1.0.157` version and checksum records remain in
`frontend/rust-crypto/Cargo.lock`, `frontend/wasm-sanitizer/Cargo.lock` and
`native/rust_ext/Cargo.lock` as ordinary reproducibility pins; no source change
is required. `ignore = []` in `native/rust_ext/deny.toml` and the empty
`cargo.advisories` list in `security/audit-allowlist.yaml` are unchanged. The
required Cargo Deny checks, the vulnerability gate and all final-source hosted
checks remain mandatory. This entry is history, not an active permission.

## Exact Go and golang.org/x/net security exception, 2026-12-11

[GO-2026-7051](https://pkg.go.dev/vuln/GO-2026-7051), also tracked as
CVE-2026-97044, reports CPU exhaustion in IDNA handling of `net/http`, and
[GO-2026-7052](https://pkg.go.dev/vuln/GO-2026-7052), also tracked as
CVE-2026-97047, reports trailer handling in `net/http/httputil.ReverseProxy`.
The official advisories fix Go 1.26 in `go1.26.12` (release commit
2026-12-08 16:43:40 UTC) and `golang.org/x/net` in v0.64.0 (published
2026-12-08 21:49:24 UTC). This does not establish exploitation or exposure of a
live deployment.

On 2026-12-11 owner egorribun explicitly approved early adoption of exactly
Go 1.26.12 for the primary toolchain, its official `golang:1.26.12-alpine3.24`
and `golang:1.26.12-bookworm` image indexes, and `golang.org/x/net` v0.64.0. The
modules that require `x/net` take only the minimums v0.64.0 declares; of these
only `golang.org/x/crypto` v0.60.0 (published 2026-12-04 22:11:39 UTC) had not
matured. Caddy's own `x/net` security replace moves to v0.64.0. The module
`go` directives stay at `1.26.11` (Caddy `1.26.10`); the fix comes from the
1.26.12 toolchain that builds and scans. The fuzz
toolchain stays on Go 1.27.4, and the global maturity rule remains. The
exception expires when the releases complete the seven-day maturity period:
`x/crypto` on 2026-12-11 at 22:11:39 UTC, Go on 2026-12-15 at 16:43:40 UTC and
`x/net` on 2026-12-15 at 21:49:24 UTC. The rebound public-integrity identities
are recorded in
[ADR-047](adr/ADR-047-risk-based-quality-policy.md#go-12612-and-golangorgxnet-v0640-early-adoption-owner-approved-2026-12-11).
The ordinary tests, `govulncheck`, immutable image verification and all
final-source hosted checks remain required. No advisory suppression, scanner
bypass, merge or deployment is authorized by this exception.

Extension, 2026-12-11: GO-2026-7051 and GO-2026-7052 also affect the Go 1.27
branch before `go1.27.5` (release commit 2026-12-08 16:43:44 UTC). On
2026-12-11 owner egorribun explicitly approved early adoption of exactly Go
1.27.5 for the bounded fuzz jobs (`go-fuzz.yml` and the `ci.yml` WS-Hub fuzz
smoke), replacing Go 1.27.4. No 1.27 image is pinned, so no image digest
changes. The extension expires on 2026-12-15 at 16:43:44 UTC, before the
closure time below.

Extension, 2026-12-11 (all Go toolchains): OSV reports
[GO-2026-7038](https://pkg.go.dev/vuln/GO-2026-7038), also tracked as
CVE-2026-97050 (memory and CPU use of `encoding/json/v2` error values), for
stdlib 1.25.0 up to but not including 1.27.5; the 1.26 line has no fix, so the
stdlib vulnerability gate failed for 1.26.12. On 2026-12-11 owner egorribun
explicitly approved moving every Go toolchain and builder to exactly Go 1.27.5:
every workflow `go-version`, `go.work`, and the official
`golang:1.27.5-alpine3.24` and `golang:1.27.5-bookworm` image indexes, read
from the Docker Hub registry. Go 1.26.12 is no longer pinned. The module `go`
directives stay at `1.26.11` (Caddy `1.26.10`). The OSV API reports no stdlib
finding for 1.27.5. This part also expires on 2026-12-15 at 16:43:44 UTC; the
rebound public-integrity identities are recorded in
[ADR-047](adr/ADR-047-risk-based-quality-policy.md#go-1275-for-every-go-toolchain-and-builder-owner-approved-2026-12-11).

Closure procedure: after 2026-12-15 21:49:24 UTC the releases are mature and
the exact pins remain as ordinary reproducibility pins; no source change is
required. Close the exception with a docs-only change that appends a closing
paragraph to this entry and updates the early-exception tracking in
`docs/superpowers/plans/STATUS.md`.

Closure, 2026-12-15: this exception is closed. Every part completed the
ordinary seven-day maturity period as scheduled: `golang.org/x/crypto` v0.60.0
(Go module proxy time `2026-12-04T22:11:39Z`) at `2026-12-11T22:11:39Z`, the Go
1.27.5 toolchains (release commit `2026-12-08T16:43:44Z`) at
`2026-12-15T16:43:44Z`, and `golang.org/x/net` v0.64.0 (Go module proxy time
`2026-12-08T21:49:24Z`) at `2026-12-15T21:49:24Z`, the last of the three. The
`Date` header of the GitHub API read 22:24 UTC on 2026-12-15 when this was
checked. The official release feed at go.dev still lists `go1.27.5` as stable,
and the module proxy still serves `x/net` v0.64.0, which the `go.mod` of the
later v0.65.0 does not retract. Go 1.26.12 is no longer pinned and needs no
closure. The exact pins remain as ordinary reproducibility pins in every
workflow `go-version`, `go.work`, the `golang:1.27.5-alpine3.24` and
`golang:1.27.5-bookworm` image references, and the `golang.org/x/net` v0.64.0
and `golang.org/x/crypto` v0.60.0 records in the Go `go.mod` and `go.sum`
files, including Caddy's `x/net` replace; no source change is required. The
module `go` directives stay at `1.26.11` (Caddy `1.26.10`). The rebound
public-integrity identities keep their own approval scope and expiry
(`2027-01-10`) in ADR-047, and this closure changes no policy record. The
ordinary tests, `govulncheck`, the OSV stdlib gate, immutable image
verification and all final-source hosted checks remain mandatory. This entry is
history, not an active permission.

## Exact Alpine apk-tools replacement exception, 2026-12-11

On 2026-12-11 Alpine replaced `apk-tools` `3.0.11-r0` with `3.0.12-r0` in the
`v3.23/main` index, in aports commit
[44ce2df6](https://github.com/alpinelinux/aports/commit/44ce2df6a4), committed
to `3.23-stable` at 07:04:27 UTC (upstream tag v3.0.12, 2026-12-10). The index
no longer offers `3.0.11-r0`, so every Caddy build failed, and with it the
hosted smoke and live acceptance runs. The removal of the reviewed version, not
an advisory, forces this change.

On 2026-12-11 owner egorribun explicitly approved early adoption of exactly
`libapk=3.0.12-r0` and `apk-tools=3.0.12-r0` in `services/caddy/Dockerfile`,
with matching contract expectations. The Caddy base image digest, the zlib
backport, the other APK pins and the global maturity rule remain unchanged.
The exception expires after seven days, on 2026-12-18 at 07:04:27 UTC. No
advisory suppression, scanner bypass, merge or deployment is authorized by this
exception; the required Caddy image scans and all final-source hosted checks
remain mandatory.

Closure procedure: until 2026-12-18 07:04:27 UTC keep this exact revision; if
Alpine removes it first, the build fails closed and a new owner-approved entry
is required. After that time the release is mature and the exact pins remain
as ordinary reproducibility pins; no source change is required. Close the
exception with a docs-only change that appends a closing paragraph to this
entry and updates the early-exception tracking in
`docs/superpowers/plans/STATUS.md`.

Closure, 2026-12-18: this exception is closed. It expired as scheduled at
`2026-12-18T07:04:27Z`, when `libapk=3.0.12-r0` and `apk-tools=3.0.12-r0`
(committed to `3.23-stable` at 07:04:27 UTC on 2026-12-11) completed the
ordinary seven-day maturity period. The `Date` header of the GitHub API read
12:52 UTC on 2026-12-18 when this was checked. The `v3.23/main` index still
offers the exact revision: the Caddy job of
[build-release-images run 50284151908](https://github.com/egorribun/university_ecosystem/actions/runs/50284151908/job/155098034778)
(attempt 1, 11:18 to 11:23 UTC, after the window) upgraded `libapk` and
`apk-tools` from `3.0.8-r0` to `3.0.12-r0` and succeeded, and the `v1.0.0` tag
already carries these pins. The exact pins remain in `services/caddy/Dockerfile`
as ordinary reproducibility pins; no source change is required. The Caddy base
image digest, the zlib backport, the other APK pins and the global maturity rule
are unchanged, and the BusyBox `1.37.0-r34` exception (until 2026-12-24) and the
`go-jose` exception (until 2027-01-10) stay active. The required Caddy image
scans and all final-source hosted checks remain mandatory. This entry is
history, not an active permission.

Superseded on 2026-12-18: later that day Alpine replaced `libapk` and `apk-tools`
`3.0.12-r0` with `3.0.13-r0` in the `v3.23/main` index and removed `3.0.12-r0`, so
the statement above that the index still offers the exact revision no longer
holds, and the live pins moved to the entry "Exact Alpine apk-tools 3.0.13
replacement exception, 2026-12-18" below. The v1.0.0 release images were built
before the replacement, as recorded above, and are unaffected.

## Exact BusyBox ash and awk replacement exception, 2026-12-16

CVE-2026-38754 reports an out-of-bounds read in the BusyBox `ash` shell, and
CVE-2026-38753 reports a use-after-free in the BusyBox `awk` applet. Alpine
fixed both in the `busybox` source package, which builds `busybox`,
`busybox-binsh` and `ssl_client`. The fixed revision differs per branch:
`1.37.0-r33` on 3.23 in aports commits
[22454934](https://github.com/alpinelinux/aports/commit/224549340465)
(CVE-2026-38754, committed 2026-12-16 at 13:21:38 UTC) and
[1fe9ee6d](https://github.com/alpinelinux/aports/commit/1fe9ee6d2144)
(CVE-2026-38753, 13:21:41 UTC), and `1.37.0-r34` on 3.24 in commits
[ed1bc41a](https://github.com/alpinelinux/aports/commit/ed1bc41a7fd8)
(CVE-2026-38754, 13:21:30 UTC) and
[6422f83c](https://github.com/alpinelinux/aports/commit/6422f83c4def)
(CVE-2026-38753, 13:21:33 UTC).

Both applets are present in both runtime images, because BusyBox is a single
multi-call binary: `/bin/sh` is `ash` and `awk` is an applet link. The images
themselves start `caddy run` and `node` directly, the Caddy image defines no
health check, and the Dockerfiles, the copied runtime scripts and the
deployment files of these two images contain no `awk` call. The repository
starts `ash` in the frontend container only for two fixed command lines: the
Compose health check `wget -qO- http://127.0.0.1:3000/healthz` run through
`CMD-SHELL`, and the Kubernetes `preStop` hook `sleep 10`. A search of the
repository found no path that passes request data to `ash` or `awk` in these
images, so this does not establish exploitation or exposure of a live
deployment. The packages remain reachable to anyone who already has command
execution inside a container. The `awk` call in the Compose NATS service
belongs to the upstream `nats` image, which this exception does not pin.

On 2026-12-16 Alpine replaced BusyBox in both package indexes and removed the
revisions this repository pinned under the 2026-12-03 entry above:
`1.37.0-r31` from `v3.23/main` and `1.37.0-r32` from `v3.24/main`. Both image
builds then failed at `apk add` (PR
[#1831](https://github.com/egorribun/university_ecosystem/pull/1831), job
"Checkov Scan": `unable to select packages: busybox ... breaks:
world[busybox=1.37.0-r32]`), and v1.0.0 could not be built. The removal of the
reviewed revisions, not only the advisories, forces this change. A simulated
install of the old pins on the pinned base images now fails the same way.

On 2026-12-16 owner egorribun, the approving security reviewer, explicitly
approved early adoption of exactly `busybox`, `busybox-binsh` and `ssl_client`
`1.37.0-r33` in `services/caddy/Dockerfile` and `1.37.0-r34` in
`frontend.Dockerfile` for PR #1831. The runtime `apk add` of each image pins
all three packages exactly: `1.37.0-r33` in Caddy (Alpine 3.23) and
`1.37.0-r34` in the frontend (Alpine 3.24), with matching contract
expectations; the old revisions `1.37.0-r31` and `1.37.0-r32` are now rejected
by the contract tests as vulnerable. The `v3.23/main` index does not offer
`-r34`, so Caddy cannot share the frontend revision. The base image digests,
the zlib backport, the other APK pins and the global maturity rule remain
unchanged. The exception expires when the releases complete the seven-day
maturity period: on 2026-12-23 at 13:21:41 UTC (Caddy) and 13:21:33 UTC
(frontend).

On 2026-12-16 `apk add --simulate` with all runtime pins together resolved
`1.37.0-r33` from `v3.23/main` on the pinned Caddy base image and
`1.37.0-r34` from `v3.24/main` on the pinned frontend base image, in three
repeated runs each. A local build of the Caddy runtime image from this source
installed all three packages at `1.37.0-r33`, and the `apk add` step of the
frontend runtime stage (built alone, without the Node build stages) installed
`1.37.0-r34`; `apk list -I` reported the exact versions in
both images, and the BusyBox banners carry the build times of the fixing
commits. With `1.37.0-r33` the `busybox` package still creates the `klogd`
account on the first free ID (UID 100 and GID 101 when installed first), so the
Caddy runtime account must still be created first: it keeps 100:101 and `klogd`
takes 101:102. A local Trivy 0.75.0 scan (CRITICAL and HIGH, unfixed ignored,
as in CI) with the database of 2026-12-16 at 19:08 UTC reported no
operating-system finding in either image, but that
database does not yet list CVE-2026-38753 or CVE-2026-38754, even for the
vulnerable base packages, so it cannot confirm the fix. This is not a hosted
Trivy result. The required image scans, the offline Caddy package check and all
final-source hosted checks remain mandatory. No advisory suppression,
`.trivyignore` entry, scanner bypass, merge or deployment is authorized by this
exception.

Closure procedure:

1. Until 2026-12-23 13:21:33 UTC, keep these exact revisions. If Alpine removes
   one from its index first, the build fails closed, as it did on 2026-12-16.
   Record a new owner-approved entry for any replacement instead of unpinning.
2. After 2026-12-23 13:21:41 UTC both releases are mature. The exact pins remain
   as ordinary reproducibility pins, like the other runtime APK pins; no
   source change is required.
3. Append a closing paragraph to this entry that records the expiry, as for the
   2026-12-03 BusyBox exception, and update the early-exception tracking in
   `docs/superpowers/plans/STATUS.md`. Confirm on the then-current source that
   the frontend and Caddy Trivy image scans report no CVE-2026-38753 or
   CVE-2026-38754 finding.

Superseded on 2026-12-17: Alpine replaced these revisions again, so the live
pins and the maturity times above moved to the entry "Exact BusyBox wget and ash
replacement exception, 2026-12-17" below; the 2026-12-23 expiry no longer
applies to the pins in the source.

## Routine npm semver repair (no exception), 2026-12-17

[GHSA-rfgr-cjwv-66j6](https://github.com/advisories/GHSA-rfgr-cjwv-66j6)
(moderate, ReDoS in range parsing) affects the npm package `semver` 6.0.0
through 6.3.1 and 7.0.0 through 7.8.5; 6.3.2 and 7.8.6 fix it. Both releases
were published on 2026-11-02 (`2026-11-02T19:47:36.521Z` and
`2026-11-02T17:05:43.359Z`), so they passed the seven-day maturity period under
`min-release-age=7` long ago. No cooldown exception is requested or applied.
The required check "Security Audit / Node.js Dependency Audit" failed in its
step "Block moderate and low npm advisories" on PR #1831.

The change is confined to development tooling. In `frontend/package-lock.json`
seventeen nested `semver` 6.3.1 records (the Babel, ESLint plugin, workbox-build
and node-exports-info consumers, whose parents accept `^6.3.1`) move to 6.3.2
with the version, resolved URL and integrity already recorded for the existing
6.3.2 records. `@hey-api/shared` 0.5.0, the dependency of the latest
`@hey-api/openapi-ts` 0.99.0, pins `semver` exactly to 7.8.4, and no newer
release of either package exists. A scoped override `@hey-api/shared` to
`semver` 7.8.6 in `frontend/package.json` resolves that edge to the existing
direct `semver` 7.8.6 pin, and the nested 7.8.4 record is removed from the lock.
Remove the override once `@hey-api/shared` itself requires 7.8.6 or later.

A comparison of both lock files by package path shows exactly these eighteen
changes and no other record, version or top-level field. The generated API
client and mocks are unchanged. The npm sanitizer projections of the SafeHtml
Semgrep row do not select `semver`, so their companion digests and the
disposition records 451 and 494 are unchanged; the pinned-source test chain in
`tests/test_verify_secrets_baseline.py` only gains a test-only layer that
restores the exact predecessor bytes of `frontend/package.json`. No advisory
suppression, scanner bypass, baseline change, ledger or policy change, global
cooldown change, merge or deployment is authorized by this repair, and all
required hosted checks remain mandatory on the final source.

## Exact BusyBox wget and ash replacement exception, 2026-12-17

CVE-2025-60876 reports that the BusyBox `wget` applet accepts control characters
and spaces in a URL, so a crafted URL can inject HTTP request headers.
CVE-2026-124747 reports a heap overflow in `wget` when it resumes an FTP download
(`-c`): a server that reports a size smaller than the local partial file makes the
remaining length negative. CVE-2026-38755 reports a stack overflow in the `ash`
shell, where a recursive shell function can exhaust the process stack. Alpine fixed
all three in the `busybox` source package, which builds `busybox`, `busybox-binsh`
and `ssl_client`, by adding the patches `0044-wget-control-chars-or-spaces-in-url`,
`0045-wget-fix-heap-overflow-on-FTP-resume-past-reported-file-size` and
`0046-ash-fix-stack-overflow-in-evalfun`. The fixed revision differs per branch:
`1.37.0-r34` on 3.23 in aports commit
[f6af83ad](https://gitlab.alpinelinux.org/alpine/aports/-/commit/f6af83adcb64af9bf1f0cdb7f6955f17775e38d1)
(`main/busybox: security fixes (CVE-2025-60876, CVE-2026-124747, CVE-2026-38755)`,
committed 2026-12-17 at 16:23:36 UTC, `pkgrel` 33 to 34), and `1.37.0-r35` on 3.24 in
commit
[6886ccb0](https://gitlab.alpinelinux.org/alpine/aports/-/commit/6886ccb041fe43c9cf0f1a76ad3d9a1f2a24785c)
(the same subject, committed 2026-12-17 at 16:15:48 UTC, `pkgrel` 34 to 35). The
`APKINDEX` build times of both packages equal these commit times, and the BusyBox
banners of the installed packages carry them.

Both applets are present in both runtime images, because BusyBox is a single
multi-call binary. The only `wget` calls of these images are the frontend health
probes, which request the fixed loopback URL `http://127.0.0.1:3000/healthz` over
HTTP: the image `HEALTHCHECK` and the Compose `CMD-SHELL` check, neither with `-c`
and neither with an FTP URL. The Caddy image defines no health check and no `wget`
call. The repository starts `ash` in the frontend container only for two fixed
command lines, the Compose health check and the Kubernetes `preStop` hook
`sleep 10`, and neither defines a shell function. A search of the repository found
no path that passes request data to `wget` or `ash` in these images, so this does
not establish exploitation or exposure of a live deployment. The packages remain
reachable to anyone who already has command execution inside a container.

On 2026-12-17 Alpine again replaced BusyBox in both package indexes and removed the
revisions this repository pinned under the 2026-12-16 entry above: `1.37.0-r34`
from `v3.24/main`, where `1.37.0-r35` is now the only BusyBox revision, and
`1.37.0-r33` from `v3.23/main`, where `1.37.0-r34` is now the only one. The
rerun of the v1.0.0 release acceptance (`live-acceptance.yml` run 50013073097,
attempt 2) then failed while building the frontend image at `apk add` with
`unable to select packages: busybox-1.37.0-r31: breaks: world[busybox=1.37.0-r34]` (and
likewise for `busybox-binsh` and `ssl_client`), so the v1.0.0 images could not be
built. The removal of the reviewed revisions, not only the advisories, forces this
change. A simulated install of the old pins on the pinned base images now fails
the same way (`breaks: world[busybox-binsh=1.37.0-r34]` on the frontend base,
`breaks: world[ssl_client=1.37.0-r33]` on the Caddy base).

Owner egorribun's standing decision of 2026-12-17 allows early adoption, without a
further question, of exactly the version that removes a release blocker (a
withdrawn package or a security fix) when it comes from the official source, is
verified and is recorded as an exception. The aports commits above are in the
official Alpine repository, and `apk` verifies the Alpine signature of the index
and of each package at install. Under that decision this change adopts exactly
`busybox`, `busybox-binsh` and `ssl_client` `1.37.0-r34` in
`services/caddy/Dockerfile` and `1.37.0-r35` in `frontend.Dockerfile`. The runtime
`apk add` of each image pins all three packages exactly, with matching contract
expectations; the replaced revisions `1.37.0-r33` (Caddy) and `1.37.0-r34`
(frontend) are now rejected by the contract tests as vulnerable. The `v3.23/main`
index does not offer `-r35`, so Caddy cannot share the frontend revision. The base
image digests, the zlib backport, the other APK pins and the global maturity rule
remain unchanged. The exception expires when the releases complete the seven-day
maturity period: on 2026-12-24 at 16:23:36 UTC (Caddy) and 16:15:48 UTC (frontend).
The pinned-source test chain in `tests/test_verify_secrets_baseline.py` only gains
a test-only layer that restores the exact predecessor bytes of the two Dockerfiles
and the Caddy contract test; no line was added or removed in them, and no ledger
row, identity or digest changed.

On 2026-12-17 `apk add --simulate` of the three pins resolved `1.37.0-r34` from
`v3.23/main` on the pinned Caddy base image (Alpine 3.23.6, which ships
`1.37.0-r30`) and `1.37.0-r35` from `v3.24/main` on the pinned frontend base image
(Alpine 3.24.2, which ships `1.37.0-r31`). The exact `apk add` step of each
runtime stage was then built alone on its pinned base image digest: the Caddy
stage without the Go builder copy, the frontend stage without the Node build
stages. `apk list -I` reported `busybox`, `busybox-binsh` and `ssl_client` at
`1.37.0-r34` in the Caddy image and at `1.37.0-r35` in the frontend image, with
`zlib-1.3.2-r1`, and the BusyBox banners read `2026-12-17 16:23:36 UTC` and
`2026-12-17 16:15:48 UTC`. The `klogd` account is still created on the first free
ID, so the Caddy runtime account must still be created first: it keeps 100:101 and
`klogd` takes 101:102. This was a local check of the install step, not a hosted
result: no local Trivy scan was run for these revisions. The required image scans,
the offline Caddy package check and all final-source hosted checks remain
mandatory. No advisory suppression, `.trivyignore` entry, scanner bypass, merge or
deployment is authorized by this exception.

Closure procedure:

1. Until 2026-12-24 16:15:48 UTC, keep these exact revisions. If Alpine removes one
   from its index first, the build fails closed, as it did on 2026-12-16 and
   2026-12-17. Record a new entry for any replacement instead of unpinning.
2. After 2026-12-24 16:23:36 UTC both releases are mature. The exact pins remain
   as ordinary reproducibility pins, like the other runtime APK pins; no source
   change is required.
3. Append a closing paragraph to this entry that records the expiry, as for the
   2026-12-03 BusyBox exception, and update the early-exception tracking in
   `docs/superpowers/plans/STATUS.md`. Confirm on the then-current source that the
   frontend and Caddy Trivy image scans report no CVE-2025-60876, CVE-2026-124747,
   CVE-2026-38755, CVE-2026-38753 or CVE-2026-38754 finding.

Closure, 2026-12-25: this exception is closed. Both releases completed the
ordinary seven-day maturity period on 2026-12-24: frontend `1.37.0-r35` at
`16:15:48 UTC` and Caddy `1.37.0-r34` at `16:23:36 UTC`. The exact `busybox`,
`busybox-binsh` and `ssl_client` pins remain in `services/caddy/Dockerfile` and
`frontend.Dockerfile` as ordinary reproducibility pins; no source change is
required. The blocking image scans "Trivy Image Scan - caddy" and "Trivy Image
Scan - frontend" of run
[51518504997](https://github.com/egorribun/university_ecosystem/actions/runs/51518504997)
passed for `main` `7ccedbcde` on 2026-12-24. They report only CRITICAL and HIGH
findings, so they say nothing about a CVE of a lower severity. That commit has
the same three pins and the same `services/caddy/Dockerfile`. Its
`frontend.Dockerfile` still used `node:24.21.0-alpine`, so the frontend result
does not cover a later base image: the same blocking scan judges that image on
the pull request that changes it. This entry is history, not an active
permission.

## Exact Alpine apk-tools 3.0.13 replacement exception, 2026-12-18

On 2026-12-18 Alpine replaced `apk-tools` and `libapk` `3.0.12-r0` with
`3.0.13-r0` in the `v3.23/main` index, in aports commit
[cb19ed2c](https://gitlab.alpinelinux.org/alpine/aports/-/commit/cb19ed2cf9d79db70d67f0219429f6dc94506b97)
(`main/apk-tools: upgrade to 3.0.13`, a cherry-pick of the master commit
`d4bf93fc`, committed to `3.23-stable` at 14:01:53 UTC, `pkgrel` 0). The
`APKINDEX` build time of both packages equals this commit time, and the `x86_64`
index lists `3.0.13-r0` as the only revision of each. The upstream release v3.0.13
(tag commit `28ba9a2d`, 13:29:53 UTC) adds two changes to v3.0.12. It restores the
32-bit layout of `struct apk_name`: the name state flags that v3.0.12 added had
grown past the 16 bits available on 32-bit architectures, which moved the `name`
field, so programs built against the older `libapk` headers read empty package
names on armv7 (aports issue 18640, which the commit names as fixed). It also makes
`adbsign` load its trusted keys through `apk_ctx_get_trust()`, to repair the
`--allow-untrusted` option (apk-tools issue 11237). None of the commits, the
issue or the release names a CVE or a security advisory. The layout fault is
specific to 32-bit architectures and the release workflows build the Caddy image
for `linux/amd64` only, so the removal of the reviewed revision, not an advisory,
forces this change, as on 2026-12-11. The `aarch64` index of `v3.23/main` had not
been regenerated when it was read and still listed `3.0.12-r0`.

The Core job of run
[50312247956](https://github.com/egorribun/university_ecosystem/actions/runs/50312247956/job/155193228966)
on the v1.0.1 pull request (#1837) then failed to build the Caddy image at
`apk add` with `unable to select packages: libapk-3.0.8-r0: breaks:
world[libapk=3.0.12-r0]` (and likewise for `apk-tools-3.0.8-r0`), so v1.0.1 could
not be built. A simulated install of the old pins on the pinned Caddy base image,
which ships `3.0.8-r0`, fails the same way. The v1.0.0 images were built before the
replacement and are unaffected.

Owner egorribun's standing decision of 2026-12-17 allows early adoption, without a
further question, of exactly the version that removes a release blocker (a
withdrawn package or a security fix) when it comes from the official source, is
verified and is recorded as an exception. The aports commit above is in the
official Alpine repository, and `apk` verifies the Alpine signature of the index
and of each package at install. Under that decision this change adopts exactly
`libapk=3.0.13-r0` and `apk-tools=3.0.13-r0` in `services/caddy/Dockerfile`, with
matching contract expectations: `tests/test_docker_startup_contracts.py` names both
pins, and `tests/test_runtime_zlib_security_pin.py` now requires them once and
rejects the withdrawn `3.0.12-r0`. The Caddy base image digest, the zlib backport,
the BusyBox `1.37.0-r34` pins, the other APK pins and the global maturity rule
remain unchanged. The exception expires when the release completes the seven-day
maturity period, on 2026-12-25 at 14:01:53 UTC. The pinned-source test chain in
`tests/test_verify_secrets_baseline.py` only gains a test-only layer that restores
the exact predecessor bytes of the Caddy Dockerfile and the Caddy contract test; no
line was added or removed in them, and no ledger row, identity or digest changed.

On 2026-12-18 the exact `apk add` step of the Caddy runtime stage was built alone
on the pinned base image digest
`sha256:d8542f48d34a9cf4e4c11a478865229840e87e4c96ea3f439101f31a5d35f75f`, as for
the BusyBox exception: the account step and the zlib backport and `apk add` step,
without the Go builder copy. It upgraded `libapk` and `apk-tools` from `3.0.8-r0`
to `3.0.13-r0` and BusyBox from `1.37.0-r30` to `1.37.0-r34`. `apk list -I`
reported `libapk-3.0.13-r0`, `apk-tools-3.0.13-r0`, `busybox`, `busybox-binsh` and
`ssl_client` at `1.37.0-r34`, and `zlib-1.3.2-r1`; `apk --version` read
`apk-tools 3.0.13-r0` and the BusyBox banner read `2026-12-17 16:23:36 UTC`. The
`caddy` account keeps 100:101 and `klogd` takes 102. The temporary image was
removed afterwards. This was a local check of the install step, not a hosted
result: no local Trivy scan was run for these revisions. The required Caddy image
scans, the offline Caddy package check and all final-source hosted checks remain
mandatory. No advisory suppression, `.trivyignore` entry, scanner bypass, merge or
deployment is authorized by this exception.

Closure procedure:

1. Until 2026-12-25 14:01:53 UTC, keep these exact revisions. If Alpine removes
   them from its index first, the build fails closed, as it did on 2026-12-11 and
   2026-12-18. Record a new entry for any replacement instead of unpinning.
2. After 2026-12-25 14:01:53 UTC the release is mature. The exact pins remain as
   ordinary reproducibility pins, like the other runtime APK pins; no source
   change is required.
3. Append a closing paragraph to this entry that records the expiry, as for the
   2026-12-11 exception, and update the early-exception tracking in
   `docs/superpowers/plans/STATUS.md`. Confirm on the then-current source that the
   Caddy Trivy image scan reports no finding for `apk-tools` or `libapk`.

Closure, 2026-12-25: this exception is closed. `3.0.13-r0` completed the
ordinary seven-day maturity period at `14:01:53 UTC`. The exact `libapk` and
`apk-tools` pins remain in `services/caddy/Dockerfile` as ordinary
reproducibility pins; no source change is required. The blocking image scan
"Trivy Image Scan - caddy" of run
[51518504997](https://github.com/egorribun/university_ecosystem/actions/runs/51518504997)
passed for `main` `7ccedbcde`, which has the same Dockerfile, on 2026-12-24. It
reports only CRITICAL and HIGH findings, so it says nothing about a finding of a
lower severity. This entry is history, not an active permission.

## Alpine package withdrawal: verified mirror, 2026-12-19

Alpine removes a package revision from its index when it ships the next one, and
that stopped the release builds on 2026-12-01, 2026-12-11, 2026-12-16,
2026-12-17 and 2026-12-18 (entries above). Owner egorribun decided on 2026-12-19
to keep verified copies of the exact `apk` pins in GHCR
([ADR-059](adr/ADR-059-alpine-apk-mirror.md),
[runbook](runbooks/alpine-apk-mirror.md)). This changes how a pinned revision is
obtained, not which revision may be pinned.

The exception rules of this document are unchanged. A pin of an immature revision
still needs its owner-approved entry, and every Alpine pin must also be listed in
`quality/alpine-apk-mirror.json`, so that its file can be published before a
Dockerfile asks for it. The signature check stays: the files are verified against
Alpine's signing keys when they are published and again at install, and
`--allow-untrusted` is never used. No advisory suppression, scanner bypass,
merge or deployment is authorized by this entry. Commit `075adf873` (2026-12-19) switched
`frontend.Dockerfile` and `services/caddy/Dockerfile` to the pinned `alpine-apk-mirror` digest.

## Exact ammonia security exception, 2026-12-23

[RUSTSEC-2026-0716](https://rustsec.org/advisories/RUSTSEC-2026-0716.html)
(GHSA-ghm4-992v-x4fj, dated 2026-12-23) affects `ammonia` 4.2.5; 4.2.7 fixes it.
From its publication the required advisory checks of `frontend/wasm-sanitizer`
fail for the locked version, which blocks PR
[#1889](https://github.com/egorribun/university_ecosystem/pull/1889). On
2026-12-23 owner egorribun approved in chat the download of `ammonia 4.2.7`
(70 550 bytes) from crates.io and its adoption before the cooldown ends. The
owner is the approving security reviewer. The
[registry index](https://index.crates.io/am/mo/ammonia) gives the publication
time `2026-12-23T04:16:41Z`, so the exception expires at
`2026-12-30T04:16:41Z`.

The exception covers only the version/checksum records of `ammonia` in
`frontend/wasm-sanitizer/Cargo.lock` and
`frontend/wasm-sanitizer/fuzz/Cargo.lock`, the version floor in
`frontend/wasm-sanitizer/Cargo.toml` and the package rebuilt from them. The
checksum of the downloaded file equals the checksum in the registry index and in
both lock records:
`46e8e86c5554732f3adf61fa85d9e5acd628c3399fce7211147b32a724532156`. The
dependency list of 4.2.7 equals that of 4.2.5, so no other package moves.

The tracked package comes from the hosted canonical build
(`reusable-e2e-wasm-build.yml`, run 51302676786, artifact 17649669143) of the
commit that updated the sources. In that build every file of `rust-crypto/pkg`
and the JavaScript glue of `wasm-sanitizer/pkg` are byte-identical to the
tracked ones, which shows that the build reproduces them. Only
`wasm_sanitizer_bg.wasm` differs (791957 to 828782 bytes), and it
names `ammonia-4.2.7`. `frontend/WASM_SOURCE_PROVENANCE.json` is the record
that the same build wrote.

The application was not exposed to the advisory: it needs the `math` and `set`
elements and `href` on `set` to be allowed, and none of the three sanitizer
modes allows them. No regression test is added for that reason. Release 4.2.6,
part of this update, also removes quadratic parsing time for tables with many
misplaced children; parsing precedes the allow list, so that fix does apply here.
Its new URL checks (`srcset`, `cite`, CSS functions) concern elements and
attributes that are not allowed.

This decision does not change routine cooldown rules, Cargo Deny configuration,
vulnerability gates or the ordinary PR flow.

Closure, 2027-01-02: this exception is closed. It expired as scheduled at
2026-12-30 04:16:41 UTC after `ammonia 4.2.7` completed the seven-day maturity
period. The entry below replaces the release because of a newer advisory.

## Exact ammonia security exception, 2027-01-02

[RUSTSEC-2026-0756](https://rustsec.org/advisories/RUSTSEC-2026-0756.html)
(CVE-2026-163707, dated 2026-12-31) affects `ammonia` from 4.2.0; 4.2.9 fixes it.
From its publication the advisory check of `frontend/wasm-sanitizer` fails for the
locked 4.2.7, first seen on PR
[#1925](https://github.com/egorribun/university_ecosystem/pull/1925). On
2027-01-02 owner egorribun approved in chat the adoption of `ammonia 4.2.9`
before the cooldown ends. The owner is the approving security reviewer. The
registry gives the publication time `2026-12-31T18:11:45Z`, so the exception
expires at `2027-01-07T18:11:45Z`.

The exception covers only the version/checksum records of `ammonia` in
`frontend/wasm-sanitizer/Cargo.lock` and
`frontend/wasm-sanitizer/fuzz/Cargo.lock`, the version floor in
`frontend/wasm-sanitizer/Cargo.toml` and the package rebuilt from them. The
sources are updated first. The tracked package and
`frontend/WASM_SOURCE_PROVENANCE.json` follow from the hosted canonical build
(`reusable-e2e-wasm-build.yml`) in the next commit of the same pull request;
until then their byte checks fail. The checksum of the downloaded file (72 631
bytes) equals the checksum in the registry index and in both lock records:
`31d30c5f6bff153d139047bcfc412b8e37a2d1430153f5bcf4d09994889bc143`. The
dependency list of 4.2.9 equals that of 4.2.7, so no other package moves.

The application was not exposed to the advisory: it needs an allowed `style`
attribute and `filter_style_properties`, and none of the three sanitizer modes
sets either. No regression test is added for that reason. Release 4.2.8, part of
this update, adds URL checks for the `ping` and `background` attributes and for
CSS `image-set`; none of them is allowed here.

Closure procedure: after 2027-01-07 18:11:45 UTC mark this exception closed; the
release stays an ordinary pin.

This decision does not change routine cooldown rules, Cargo Deny configuration,
vulnerability gates or the ordinary PR flow.
