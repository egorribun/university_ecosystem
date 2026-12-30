# ADR-059: Verified copies of the exact Alpine package pins in GHCR

## Status

Accepted by the owner on 2026-12-19, for v1.1. Phase 1 (the manifest, the tool, the
publishing workflow, the contract tests and the documentation) and Phase 2
(switching the consuming Dockerfiles to the published image digest) are both
implemented; `services/caddy/Dockerfile` and `frontend.Dockerfile` mount
`ghcr.io/egorribun/university_ecosystem/alpine-apk-mirror@sha256:2a55c9516e349a66e142cb524498f33142ebdb26d21c4e493335eee0871c6893`.
The [runbook](../runbooks/alpine-apk-mirror.md) holds the exact steps.

## Context

The runtime images pin Alpine packages exactly (`apk add name=version`) so that a
build installs the revision that was reviewed, scanned and approved under
[ADR-050](ADR-050-security-release-cooldown-exceptions.md). Alpine keeps only the
current revision of a package in each branch index and removes the previous one
when it ships the next. A pin therefore stops resolving the day Alpine replaces
that revision, and the build fails closed at `apk add`. In December 2026 five
replacements broke the release builds, and each needed an owner-approved
exception entry in the
[cooldown procedure](../DEPENDENCY_COOLDOWN_EMERGENCY.md) and a source change:

| Date | Revision removed from the index | Effect |
| --- | --- | --- |
| 2026-12-01 | OpenSSL 3.5.9-r1 and `apk-tools` 3.0.9-r0 (`v3.23`), OpenSSL 3.5.9-r2 (`v3.24`) | every Caddy build failed |
| 2026-12-11 | `apk-tools` 3.0.11-r0, replaced by 3.0.12-r0 (`v3.23`) | Caddy build, hosted smoke and live acceptance failed |
| 2026-12-16 | BusyBox r31 (`v3.23`) and r32 (`v3.24`) | both runtime images failed (PR #1831) |
| 2026-12-17 | BusyBox r33 (`v3.23`) and r34 (`v3.24`) | the v1.0.0 acceptance rerun failed |
| 2026-12-18 | `apk-tools` 3.0.12-r0, replaced by 3.0.13-r0 (`v3.23`) | the v1.0.1 Core job failed |

The pins are reviewed decisions. The failure is not that Alpine ships newer
packages but that the build can no longer obtain the reviewed bytes.

The repository already carries one hand-made answer for one package: the zlib
backport that Alpine no longer indexes is carved by byte range out of the
immutable `alpine-virt` release image, pinned by sha256, and installed from a
local file, so `apk` still verifies its signature. This ADR generalizes that idea
to every exact pin without carving release images.

## Decision

**Keep our own copies of the pinned `.apk` files in GHCR, and verify the Alpine
signature at build time. Builds fail closed: never fall back to the live mirror
silently, and never install an unsigned package.**

1. [`quality/alpine-apk-mirror.json`](../../quality/alpine-apk-mirror.json) is the
   single source of truth. For each consuming Dockerfile stage (a *set*) it lists
   the Alpine branch, the digest-pinned base image whose keys install the packages,
   and every package with its repository, version, architecture, byte size and
   sha256.
2. [`scripts/quality/alpine_apk_mirror.py`](../../scripts/quality/alpine_apk_mirror.py)
   (standard library only, run with `python -I`) downloads the listed files only
   from `dl-cdn.alpinelinux.org`, checks each against the pinned size and digest,
   verifies Alpine's signature with `apk verify`, and writes the files plus a
   provenance record. Its `lock` command pins the sizes and digests of new
   entries for a bump, and only after the same signature check; `--all` recomputes
   every entry.
3. [`alpine-apk-mirror.yml`](../../.github/workflows/alpine-apk-mirror.yml) runs
   that tool on `main` by manual dispatch and publishes the verified files as a
   data-only image, signed with keyless cosign and attested with GitHub build
   provenance, in the way the release images are.
4. The consuming Dockerfiles mount that image by digest and install the files with
   `apk add --no-network`. `apk` checks the Alpine signature again against the keys
   of the base image, and `--allow-untrusted` is never used (a test proves the flag
   appears nowhere in the repository).

## Design

### Manifest

A set binds one stage of one Dockerfile to one Alpine branch:

| Set | Consumer | Alpine branch | Base image | Packages |
| --- | --- | --- | --- | --- |
| `caddy-builder` | `services/caddy/Dockerfile` stage 1 | v3.24 | `golang:1.27.5-alpine3.24` | 2 |
| `caddy-runtime` | `services/caddy/Dockerfile` stage 2 | v3.23 | `caddy:2.11.7-alpine` | 13 |
| `frontend-runtime` | `frontend.Dockerfile` stage 6 | v3.24 | `node:24.24.0-alpine3.24` | 7 |

Every base image is pinned by digest in the manifest, and a test requires it to be
identical to the stage's `FROM` line. The exact `zlib=1.3.2-r1` pins of both
runtime images are listed under `external_pins`, with their sha256 digests, as
pins the images obtain by their own checksum-pinned route; a test binds those
digests to the Dockerfiles and to the older runtime contract tests. The go
service builders (`gateway`, `ws-hub`, `file-processor`)
run `apk add git ca-certificates` without exact versions, so they have nothing to
mirror. The `staged` flag of a package marks a revision that is published ahead of its
use (see below).

A test requires that every exact apk pin in every Dockerfile of the repository is
listed, that each stage pins exactly its set, and that the manifest has its
canonical serialization. The test accepts both spellings of a pin
(`name=version` and `name-version.apk`), so it stays valid after phase 2.

### Verification and what each check proves

| Check | Where | Proves |
| --- | --- | --- |
| HTTPS to `dl-cdn.alpinelinux.org`, no redirect, no other host | tool | transport only |
| byte size and sha256 from the manifest | tool, every run | the file is the reviewed one; a replaced or damaged file is refused |
| `apk verify` with the key directory of the architecture, in the digest-pinned base image, with no network, read-only, unprivileged, all capabilities dropped | tool, every run | Alpine's signing key signed this exact package, whole file consistent |
| digest of the mirror image in the Dockerfile | consumer build | the build mounts exactly the published bytes |
| `apk add` signature check against `/etc/apk/keys` | consumer build | Alpine signed what is installed, again, whatever the registry served |
| cosign signature and build provenance of the image | publish | who published the image; not needed for package authenticity |

The registry copy is therefore a cache and not a trust anchor: a tampered image
fails at install because it cannot carry an Alpine signature. The base image is
the trust root, and it is already pinned by digest. The signature proves that
Alpine published the package; it does not prove the absence of vulnerabilities,
so the cooldown and advisory rules of ADR-050 still decide which revision is
pinned.

The tool reads the architecture's own keys from `/usr/share/apk/keys/<arch>` of the
base image: they are the same keys that `/etc/apk/keys` holds on a host of that
architecture. It also checks that the base image's `/etc/alpine-release` belongs to
the set's branch and records the key digests and the `apk` version in the
provenance record. `apk verify` must report exactly the expected files, each `OK`.
Any failure removes all partial output, so the output directory either holds a
complete verified mirror or does not exist.

### Image layout

The published image has no shell and no process (`FROM scratch`, `USER 65534`):

```
/apk/<set>/<arch>/<name>-<version>.apk
/manifest.json      the manifest the files were verified against
/provenance.json    source URLs, digests, base images, Alpine release, apk version, keys
```

Tags are unique per run (`run-<id>-<attempt>`); consumers pin the digest.

### Consumption (phase 2)

Each consuming `RUN` mounts the set read-only and installs the exact files:

```dockerfile
RUN --mount=type=bind,from=ghcr.io/egorribun/university_ecosystem/alpine-apk-mirror@sha256:<digest>,source=/apk/caddy-runtime,target=/tmp/alpine-apk zlib_arch="$(apk --print-arch)" \
    ... \
    && apk add --no-cache --no-network \
      "/tmp/alpine-apk/${zlib_arch}/musl-1.2.5-r24.apk" \
      ...
      zlib=1.3.2-r1 /tmp/zlib.apk
```

`--no-network` makes the live index unreachable, so a missing or wrong file cannot
be replaced silently by a package from the mirror, and nothing is left in an image
layer. The Caddy builder stage keeps network access, because `git` needs
unpinned libraries, and names its two files explicitly, so a missing file is an
error there too. A file is installed only if it passes the signature check; there
is no flag that skips it.

### Bootstrap and bumps

The image cannot exist before the workflow has run on `main`, so the change has two
phases. Phase 1 adds the manifest, the tool, the workflow, the tests and the
documents, and leaves the Dockerfiles as they are, so nothing breaks before the
first publication. Then the owner dispatches the workflow and phase 2 changes the
Dockerfiles to the published digest.

A later bump needs the new revision published before the Dockerfile asks for it:

1. Add the new revision to the manifest with `"staged": true`, keep the old one,
   run `lock --write`, and merge to `main`. The agreement test passes because a
   staged package is not required to be pinned.
2. Dispatch the workflow on `main` and take the new digest.
3. In one pull request pin the new version and digest in the Dockerfile, remove
   the staged flag, and drop the old revision.

If Alpine withdraws a revision before it was mirrored, the ADR-050 exception
decides the replacement, which is then mirrored the same way.

## Consequences

- A withdrawn Alpine revision no longer stops a build: the reviewed bytes come from
  the pinned image, and the build does not depend on the state of Alpine's index.
- Runtime image builds depend on GHCR availability at the pinned digest and fail
  closed without it, the same way they depend on Docker Hub for the base images.
- The GHCR package must be public, so that fork builds, local builds and every
  workflow can mount it without credentials. The owner sets that once after the
  first publication; the workflow already publishes with `packages: write` only.
- A bump of a pin takes two merges instead of one. The staged flag keeps the first
  merge green.
- Unpinned transitive libraries still come from the live index (for example the
  libraries of `git`); the runtime stages need none of them.
- The manifest covers `x86_64` only. Release images build for `linux/amd64`, and on
  2026-12-19 the `aarch64` indexes of `v3.23` and `v3.24` still list BusyBox
  1.37.0-r31/r32 and `apk-tools` 3.0.12-r0, so the pinned revisions do not exist
  for `aarch64` yet. They failed to install there before this change too. Adding
  the architecture is a manifest change plus `lock --arch aarch64` once Alpine
  publishes the revisions.
- No scheduled run exists. The published digest is pinned in the Dockerfiles, so
  republishing is needed only when the manifest changes.

## Alternatives considered

- **Keep the exact pins and handle each withdrawal as an exception.** This is the
  situation that stalled the release five times.
- **Commit the `.apk` files to the repository.** About 12 MiB of binary files per
  bump would stay in history and in every clone, and the secret scanners would see
  them.
- **Run our own signed `apk` repository.** It would need our own signing key as a
  second trust anchor in the images, or `--allow-untrusted`. Both are forbidden.
- **Vendor Alpine's signed `APKINDEX` snapshot as a local repository.** `apk` then
  reads index entries for packages whose files are absent from the local copy and
  can fail on an unpinned dependency, and the snapshot is stale the next day.
- **Unpin and run `apk upgrade`.** It removes the reviewed-revision guarantee and
  the cooldown rules.
- **Carve packages out of release images, as for zlib.** It works for the few
  backports that were released in a point release, not for the general case.

## Not covered

- The zlib route stays as it is (see `external_pins`). Moving it to the mirror is a
  follow-up that needs a rewrite of its shell-level contract tests.
- Unpinned `apk add` calls in the go service builders.
- Debian-based images (`backend.Dockerfile`), which do not use `apk`.

## Evidence

Recorded on 2026-12-19, local, not hosted evidence. The tool downloaded and
verified all 22 pinned `x86_64` files (11.6 MiB) from the official mirror in about
25 seconds; a second download with `curl` gave identical digests. In the pinned
base images `apk verify` reports `UNTRUSTED signature` for a package checked with
the wrong architecture's keys or with its signature segment removed, and `file
format is invalid or inconsistent` after one byte of the data segment was changed.
A throwaway build of the Caddy and frontend runtime stages and of the Caddy builder
stage against a locally built mirror image installed exactly the pinned revisions,
and the same builds failed when the mirror held a changed, an unsigned or a missing
file. A scan with detect-secrets finds nothing in the new files.
