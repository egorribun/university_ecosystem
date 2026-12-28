# Temporal network access

This runbook describes the listener and network boundaries in the pinned
Temporal Server 1.30.7 Compose configuration. It records a scoped runtime proof
and its evidence boundaries; it is not a claim that every other container can
reach only port 7233.

## Listener inventory

| Port | Listener | Network binding and boundary |
| --- | --- | --- |
| 7233 | Frontend gRPC | Bound to `0.0.0.0`; configured JWT authorization applies to frontend RPC requests. |
| 6933 | Frontend membership | Bound with the frontend address on attached networks; it is not covered by the JWT checks. |
| 7243 | Frontend HTTP API | Bound with the frontend address on attached networks; HTTP calls forwarded to RPC handlers use the configured authorization. Full Compose publishes this port on host loopback. |
| 8000 | Prometheus metrics | Bound to `0.0.0.0`; has no Temporal JWT authorization and is used by the container-local health check. It is not host-published in the reviewed Compose profiles. |
| 7936 | pprof | Configured by port in source; Temporal Server 1.30.7 defaults its omitted host to `localhost`. The runner's intended checks do not include a live probe of this socket. |
| 6934, 6935, 6936, 6939, 7234, 7235, 7236, 7239, 7246 | Internal service listeners | Bound to `127.0.0.1` inside the Temporal container. These are the nine ports targeted by the runner's peer-negative checks. |

The worker scanner's system client uses `internal-frontend`. That listener has
the `NoopClaimMapper` and must remain loopback-only; do not publish its ports or
change its bind address. The entrypoint also enforces the fixed single-container
service list and requires HTTPS for JWKS retrieval.

Temporal does not start by default: it and the file processor, which only it
uses, carry the Compose profile `temporal`. `./start-docker.ps1 -Temporal` starts
them; a manual Compose command takes `--profile temporal`.

## Host publications and Compose peers

The normal Compose profile publishes gRPC 7233 on host loopback. Full Compose
publishes 7233 and HTTP API 7243 on host loopback. These publications constrain
access through the host; they do not filter direct connections from other
containers attached to Temporal's networks. The listener bind addresses above
define the peer-reachability boundary.

## Starting the managed namespace bootstrap

Use the PowerShell 7 launcher for the full stack, following the
[Ignition instructions in the README](../../README.md#2-ignition), with the
Temporal switch:

```powershell
.\start-docker.ps1 -Build -Temporal
```

Before namespace initialization, the launcher issues a short-lived
`default:admin` profile. The initializer first tries the worker's
`default:write` credentials and uses the bootstrap profile only when namespace
administration is required. Keep the long-running worker at `default:write`.
The public frontend JWT and loopback-only internal frontend configuration stay
unchanged.

Direct `docker compose up` and the `scripts/dc.ps1` / `scripts/dc.sh` wrappers
do not issue the profile. If `.temporal-bootstrap/profile.toml` is absent, the
initializer's bind uses `create_host_path: false` and startup fails closed.
Keep this short-lived profile local: `.gitignore` and `.dockerignore` must
exclude `.temporal-bootstrap/` from commits and Docker build contexts.

## Runner scope and evidence boundary

A source-bound runtime proof on a separately recorded source snapshot passed in 46.292 seconds. Public gRPC
7233 connected, five JWT denial controls passed, and the `jwks` peer was refused
on each of the nine internal ports listed above. The file processor used
`default:write` to process a permissioned workflow; a traversal job was rejected
before any S3/object-storage request (the Compose `minio` service runs SeaweedFS
per [ADR-042](../adr/ADR-042-seaweedfs-default-object-storage.md)). Both built-in scanner workflow-start markers appeared,
with no fatal marker. This confirms scanner startup markers, not scanner polling.

The proof does not cover unlisted ports or a live pprof check on 7936. It is bound
to a separately recorded source snapshot and does not establish hosted required
checks for the post-CAS source. The earlier retry failed during Go test compilation
before its test body ran; that separate failed receipt remains preserved and does
not change this later scoped pass.

Cleanup was independently verified: Compose down exited successfully, no resources
with the exact project label remained, the bootstrap lease was scrubbed, and the
runtime-input directory was empty with its protected ACL retained. Synthetic
inputs were removed. These results do not establish the full repository gate or
hosted acceptance.

If the required boundary changes to “all other peers can reach only 7233,”
host-loopback publications do not satisfy that requirement. A network ACL or
topology change needs its own design and owner approval. Keep the current JWT,
JWKS, scanner, and loopback internal-listener settings intact while evaluating
such a change.

## Source references

- [README startup instructions](../../README.md#2-ignition)
- [PowerShell 7 startup launcher](../../start-docker.ps1)
- [Namespace initializer](../../scripts/temporal/namespace-init.sh)
- [PowerShell Compose wrapper](../../scripts/dc.ps1) and [shell Compose wrapper](../../scripts/dc.sh)
- [Bootstrap runtime contract tests](../../tests/test_temporal_bootstrap_runtime.py)
- [Temporal listener and authorization configuration](../../services/temporal/config.yaml)
- [Temporal entrypoint and fixed service list](../../services/temporal/entrypoint.sh)
- [Normal Compose profile](../../docker-compose.yml)
- [Full Compose profile](../../docker-compose.full.yml)

## Tokens and restarts in the Helm chart

This section applies to `temporal.server.enabled=true` in
`charts/university-ecosystem`.

Both tokens are RS256 JSON Web Tokens signed with the backend's signing key, with
the `kid` of that key (`primary` unless changed; see `/.well-known/jwks.json`) and
audience `temporal`. That key also signs user sessions, so whoever holds it is a
Temporal administrator. Mint on a trusted machine that holds the key, and put the
results only into the secret store.

```bash
b64u() { openssl base64 -A | tr '+/' '-_' | tr -d '='; }
jwt() { # <subject> <permission> <lifetime in seconds> <private key file> [kid]
  now=$(date +%s)
  h=$(printf '{"alg":"RS256","typ":"JWT","kid":"%s"}' "${5:-primary}" | b64u)
  p=$(printf '{"sub":"%s","aud":"temporal","iat":%s,"exp":%s,"permissions":["%s"]}' \
    "$1" "$now" "$((now + $3))" "$2" | b64u)
  printf '%s.%s.%s' "$h" "$p" "$(printf '%s.%s' "$h" "$p" | openssl dgst -sha256 -sign "$4" -binary | b64u)"
}

# File processor: property temporal-api-key of the application Secret.
jwt file-processor default:write 31536000 jwt.pem

# First start only: property profile.toml of the Temporal admin Secret.
printf "[profile.default]\naddress = '127.0.0.1:7233'\nnamespace = 'default'\napi_key = '%s'\n" \
  "$(jwt temporal-namespace-bootstrap default:admin 300 jwt.pem)" > profile.toml
```

- **First install.** The admin token lives five minutes, and that time covers the
  secret synchronisation, the schema Job, image pulls, the server start and the
  initial JWKS fetch. If
  the pod stays not Ready and `namespace-init` restarts, mint a new
  `profile.toml`, write it to the store and wait about two minutes for the
  Secret to reach the pod; the sidecar then creates the namespace. No reinstall
  is needed.
- **Admin token after that.** An expired `profile.toml` may stay in the store: a
  restart verifies the namespace with the worker token.
- **Worker token expiry.** Mint a new one before `exp`, then restart the file
  processor, which reads it only at start
  (`kubectl rollout restart deployment/<release>-...-file-processor`). The
  Temporal deployment does not need a restart: its sidecar deletes its
  temporary profile on exit and kubelet refreshes the mounted Secret in place
  for future restarts.
- **Backend signing key rotation.** Keep the old public key in the JWKS until
  every token signed with it is replaced: publish the new key, wait for
  Temporal's `1m` JWKS refresh, mint a new worker token with the new key and
  `kid`, restart the file processor, then retire the old key. Removing it
  earlier cuts the file processor off.
- **Frontend certificate, database password or CA renewal.** The pods are not
  restarted by a Secret change (the checksum annotation covers the ConfigMap
  only), so restart the Temporal deployment; after a CA change restart the file
  processor as well.
- **Upgrades and drains.** The server runs one replica, so each restart
  interrupts file processing for the time the server needs to start. Workflow
  state stays in PostgreSQL and the work resumes.

