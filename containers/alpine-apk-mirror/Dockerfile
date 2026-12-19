# syntax=docker/dockerfile:1.27.1@sha256:4edf897a3ffa55b89f906fc8cc78afdb3f1834cc9c7083565e611a8a7d5fe99e
# Data-only image that holds the verified Alpine packages for the exact apk pins
# in quality/alpine-apk-mirror.json (ADR-059). The build context is the output
# directory of `scripts/quality/alpine_apk_mirror.py fetch`, which only exists
# after every file passed its sha256 pin and Alpine's `apk verify` signature
# check. The image has no shell and no process: consumers read it with
# `RUN --mount=type=bind,from=...` and apk checks the signatures again at
# install, so this registry copy is a cache, not a trust anchor.
FROM scratch

LABEL org.opencontainers.image.title="alpine-apk-mirror" \
      org.opencontainers.image.description="Verified Alpine apk files for the exact pins of the University Ecosystem images"

COPY apk/ /apk/
COPY manifest.json provenance.json /

USER 65534:65534
HEALTHCHECK NONE
