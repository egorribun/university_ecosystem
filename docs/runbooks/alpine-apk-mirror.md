# Alpine APK mirror

The runtime images pin exact Alpine packages. Alpine removes a revision from its
index when it ships the next one, so
[ADR-059](../adr/ADR-059-alpine-apk-mirror.md) keeps verified copies of every
pinned `.apk` file in GHCR. This runbook is the procedure; the ADR holds the
design and the trust model.

| Piece | Path |
| --- | --- |
| Pins, sizes and digests (single source of truth) | [`quality/alpine-apk-mirror.json`](../../quality/alpine-apk-mirror.json) |
| Download, verify and lock tool | [`scripts/quality/alpine_apk_mirror.py`](../../scripts/quality/alpine_apk_mirror.py) |
| Publishing workflow (manual, `main` only) | [`.github/workflows/alpine-apk-mirror.yml`](../../.github/workflows/alpine-apk-mirror.yml) |
| Data-only image definition | [`containers/alpine-apk-mirror/Dockerfile`](../../containers/alpine-apk-mirror/Dockerfile) |

The tool needs Python 3.14 and Docker. It always runs isolated
(`python -I`). Docker runs the signature check inside the digest-pinned base image
of each set.

## Check the manifest

```shell
python -I scripts/quality/alpine_apk_mirror.py validate --manifest quality/alpine-apk-mirror.json
```

This is offline. `tests/test_alpine_apk_mirror_manifest.py` also requires every
exact apk pin in every Dockerfile to be listed, the pins of each consuming stage to
equal its set, and no `apk` option that accepts untrusted packages to appear
in scanned root Dockerfiles and Compose files or under `scripts/`, `.github/`,
`containers/`, `infrastructure/`, `services/`, and `k8s/`.

## Verify the pins against the official mirror

```shell
python -I scripts/quality/alpine_apk_mirror.py fetch \
  --manifest quality/alpine-apk-mirror.json --output <empty or absent directory>
```

Every file must match the pinned size and sha256, and `apk verify` must accept its
Alpine signature. On any failure the output directory does not exist afterwards.
Delete the directory when you are done.

## Publish

Publishing is the owner's decision, from `main` only.

1. Merge the manifest change to `main`.
2. Run the workflow **Alpine APK Mirror** from `main` (`workflow_dispatch`). It
   validates the manifest, downloads and verifies the files, builds the data-only
   image, pushes it as `run-<run id>-<attempt>`, attests its provenance, signs it
   with keyless cosign and verifies both.
3. Take the immutable reference from the job summary or from `reference.json` inside the
   `alpine-apk-mirror-<run id>-attempt-<attempt>` artifact. Pin that exact digest in the Dockerfiles; never a tag.
4. After the first publication, set the GHCR package to public and link it to the
   repository, so that local and fork builds can mount it without credentials.

## Bump a pin

A Dockerfile can only ask for files that are already published, so a bump is
done in this order:

1. Add the new revision to its set in the manifest with `"staged": true`. Keep the
   old revision.
2. Run `python -I scripts/quality/alpine_apk_mirror.py lock --manifest
   quality/alpine-apk-mirror.json --write`. It downloads only the entries that have
   no pin yet, verifies their signatures, and writes their sizes and digests.
   Review the manifest diff: only the new entries may change. `lock --all`
   downloads every entry again and replaces its pin, which proves that the pins
   still match upstream; it fails with `HTTP 404` once Alpine has removed an old
   revision.
3. Merge to `main`. The agreement test passes, because a staged package is not
   pinned yet. Run the workflow and take the new digest.
4. In one pull request, pin the new version and the new digest in the Dockerfile,
   remove the `staged` flag, delete the old revision from the manifest, and update
   the contract tests that name the version. The usual
   [cooldown](../DEPENDENCY_COOLDOWN_EMERGENCY.md) exception entry still records why
   that exact revision is pinned.

The `aarch64` architecture is not mirrored. To add it, list it in `architectures`
and run `lock --arch aarch64`; the command fails until Alpine has published every
pinned revision for `aarch64`.

## When something fails

| Symptom | Meaning | Action |
| --- | --- | --- |
| `the mirror answered HTTP 404` | Alpine already removed the pinned revision | The revision was not mirrored in time. Choose the replacement under the ADR-050 exception rules, then bump as above. |
| `does not match the pinned sha256 digest` | The mirror served different bytes for the same name | Do not repin. Stop and report it; this should not happen for a signed package. |
| `UNTRUSTED signature` or `file format is invalid or inconsistent` | The file is unsigned, damaged or signed by an unknown key | Do not publish. Check the base image digest and the Alpine branch of the set. |
| `the base image of <set> is Alpine X, not branch Y` | The base image or the branch in the manifest is wrong | Fix the manifest so the set names the branch of its base image. |
| A consumer build fails at `apk add` with `UNTRUSTED signature` | The mounted image holds a changed, unsigned or foreign file | Do not bypass. Rebuild the mirror from `main` and pin the new digest. |
| A consumer build cannot pull the mirror image | The package is private or GHCR is unavailable | Make the package public once; otherwise wait. Never replace the mount with a live-index install. |

## Never

- Never pass `--allow-untrusted` to `apk`, and never add an option that skips the
  signature check to the tool.
- Never edit a digest in the manifest by hand; use `lock`.
- Never pin a mirror tag in a Dockerfile; pin the digest.
- Never fall back to the live Alpine index for a pinned package.
