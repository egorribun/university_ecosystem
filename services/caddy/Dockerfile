# Multi-stage build: compile the locked Caddy edge binary (upstream Caddy v2.11.7
# plus the mholt/caddy-ratelimit plugin) and copy it into the matching slim
# Caddy runtime image.
#
# The ratelimit plugin adds a zone-based `rate_limit` directive that can
# throttle WebSocket upgrade requests before they reach the backend.
# Standard caddy:2-alpine does NOT include this module.
#
# AUD-482: the complete Go module graph is committed in go.mod and go.sum, and
# the build runs with -mod=readonly. A missing or drifted dependency fails the
# build instead of resolving a new graph inside the image. The build context is
# this directory, so the module files must stay beside this Dockerfile.

ARG CADDY_VERSION=2.11.7

# ── Stage 1: build ────────────────────────────────────────────────────────────
FROM golang:1.26.11-alpine3.24@sha256:ae52b5bc6ed045a9ed26ab03dc19327a802a9cc9aa8b27ed57f5c6b60579b0bb AS builder

ARG CADDY_VERSION

# git serves the go command's direct VCS fallback for any module the proxy does
# not serve; the locked graph itself is fetched through the module proxy.
RUN apk add --no-cache \
      ca-certificates=20261020-r0 \
      git=2.54.1-r0

WORKDIR /src
COPY go.mod go.sum main.go ./
# The committed Caddy requirement must name the version this image is built for.
RUN grep -Fq "github.com/caddyserver/caddy/v2 v${CADDY_VERSION}" go.mod \
    && GOTOOLCHAIN=local CGO_ENABLED=0 go build \
      -mod=readonly -trimpath -buildvcs=false \
      -tags nobadger,nomysql,nopgx -ldflags "-w -s" \
      -o /usr/bin/caddy .

# ── Stage 2: runtime ──────────────────────────────────────────────────────────
FROM caddy:2.11.7-alpine@sha256:d8542f48d34a9cf4e4c11a478865229840e87e4c96ea3f439101f31a5d35f75f

COPY --from=builder /usr/bin/caddy /usr/bin/caddy

# The pinned upstream Alpine image runs as root and does not ship a named
# runtime account. Upgrade only the fixed, explicitly versioned security
# packages so repeated builds cannot silently resolve different inputs, then
# create the account used by Docker Compose and Kubernetes deployments.
# Keep the mature zlib backport available after the moving APKINDEX replaces it.
# Fetch only its byte range from the official Alpine 3.23.8 release ISO. The
# checksum and Alpine's APK signature independently bind the downloaded bytes.
RUN zlib_arch="$(apk --print-arch)" \
    && case "$zlib_arch" in \
      x86_64) zlib_sha256="ee62e1864c235901e2aa4d1868c7ae8f7cc5d0740a98c48a2525332eb4bfda73" ;; \
      aarch64) zlib_sha256="82d52fa82a46c73aae8b9f95d7f31a196137f3ce4a000980cdbbfc05c245e7bf" ;; \
      *) echo "Unsupported zlib architecture: $zlib_arch" >&2; exit 1 ;; \
    esac \
    && case "$zlib_arch" in \
      x86_64) zlib_range="16177152-16233356"; zlib_size=56205; zlib_iso_size=71303168 ;; \
      aarch64) zlib_range="16326656-16380986"; zlib_size=54331; zlib_iso_size=94756864 ;; \
    esac \
    && zlib_expected="206|bytes ${zlib_range}/${zlib_iso_size}|${zlib_size}|" \
    && attempt=1 \
    && while :; do \
      rm -f /tmp/zlib.apk || exit 1; \
      if zlib_response="$(curl --fail --silent --show-error --proto '=https' \
          --connect-timeout 5 --max-time 20 --max-filesize "$zlib_size" \
          --range "$zlib_range" --header 'Accept-Encoding: identity' \
          --output /tmp/zlib.apk \
          --write-out '%{http_code}|%header{content-range}|%header{content-length}|%header{content-encoding}' \
          "https://dl-cdn.alpinelinux.org/alpine/v3.23/releases/${zlib_arch}/alpine-virt-3.23.8-${zlib_arch}.iso")" \
        && { [ "$zlib_response" = "$zlib_expected" ] || [ "$zlib_response" = "${zlib_expected}identity" ]; } \
        && [ "$(wc -c < /tmp/zlib.apk)" -eq "$zlib_size" ]; then \
        break; \
      fi; \
      if [ "$attempt" -ge 3 ]; then echo "Unable to fetch the pinned Alpine archive" >&2; exit 1; fi; \
      attempt=$((attempt + 1)); \
      sleep 2 || exit 1; \
    done \
    && printf '%s  %s\n' "$zlib_sha256" /tmp/zlib.apk | sha256sum -c - \
    && apk update \
    && apk add --no-cache \
      musl=1.2.5-r24 \
      musl-utils=1.2.5-r24 \
      libapk=3.0.11-r0 \
      apk-tools=3.0.11-r0 \
      libcrypto3=3.5.10-r0 \
      libssl3=3.5.10-r0 \
      busybox=1.37.0-r31 \
      busybox-binsh=1.37.0-r31 \
      ssl_client=1.37.0-r31 \
      c-ares=1.34.9-r0 \
      brotli-libs=1.2.1-r0 \
      libcurl=8.23.0-r0 \
      curl=8.23.0-r0 \
      zlib=1.3.2-r1 /tmp/zlib.apk \
    && rm /tmp/zlib.apk \
    && addgroup -S -g 101 caddy \
    && adduser -S -D -H -u 100 -G caddy caddy \
    && chown -R 100:101 /data /config /etc/caddy

USER 100:101

# Kubernetes supplies liveness/readiness probes for this edge proxy.
#checkov:skip=CKV_DOCKER_2:health is enforced by the Kubernetes probes.
