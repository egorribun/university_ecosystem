# ExternalSecrets for Staging Helm Releases

This directory declares `external-secrets.io/v1` `ExternalSecret` manifests covering the application `Secret` objects and keys read by the default rendered staging templates of `charts/university-ecosystem` (`values-staging.yaml`) and `charts/revocation-store` (`values-staging.yaml`).

- **API version**: `external-secrets.io/v1` (replaces `v1beta1`, which External Secrets Operator 3.0 removed).
- **Secret store**: `ClusterSecretStore/vault-store` with `refreshInterval: 1m`.
- **Target policy**: `creationPolicy: Owner` and `deletionPolicy: Retain` in namespace `university-ecosystem`.
- **Content scope**: each manifest loads one whole Vault path (`spec.dataFrom` with `extract`), so no manifest names a key or holds a value. The property names inside a path are the key names of the Kubernetes Secret, exactly as listed below (nothing is renamed).

`university/helm-release` belongs to the Helm chart alone. Do not point it at `university/backend` or any other path: the chart reads exactly the key names listed below.

**Not covered here, create them another way before installing:** the image pull Secret `ghcr-pull` (`imagePullSecrets`) and the TLS Secret `university-ecosystem-tls` (registry credentials and certificates come from the platform, for example `kubectl create secret` or cert-manager).

## Keys each path must hold

`tests/test_helm_external_secrets_contract.py` compares these lists with the keys that the rendered staging charts read, in both directions. The manifests cannot check the content of a path: a property that is missing there stays unnoticed by External Secrets and shows as a pod that fails to start (`CreateContainerConfigError`, or a mount that waits for the key).

### `university-application` from `university/helm-release`

- audit-log-secret
- csrf-hmac-secret
- cwv-manual-tester-user-ids
- elasticsearch-password
- idempotency-hmac-secret
- internal-hmac-secret
- jwt-rsa-private-key
- jwt-rsa-public-key
- jwt-secret
- mfa-email-delivery-active-kek-id
- mfa-email-delivery-keks
- mfa-email-otp-active-hmac-key-id
- mfa-email-otp-hmac-keys
- mfa-totp-encryption-keys
- mfa-trusted-device-active-hmac-key-id
- mfa-trusted-device-hmac-keys
- minio-access-key
- minio-secret-key
- spicedb-preshared-key
- temporal-api-key
- token-hmac-secret
- ws-hub-internal-secret

### `university-connections` from `university/connections`

- database-url
- migration-database-url
- nats-auth-token
- nats-url
- notifications-database-url
- rate-limit-storage-uri
- redis-backend-url
- redis-gateway-url
- redis-revocation-url

### `redis-credentials` from `university/redis`

- redis-password

### `revocation-redis-credentials` from `university/revocation-redis`

- revocation-redis-password

### `university-nats-config` from `university/nats`

- nats-server.conf

### `university-internal-grpc-gateway-client` from `university/internal-grpc/gateway-client`

- ca.crt
- tls.crt
- tls.key

### `university-internal-grpc-file-processor-server` from `university/internal-grpc/file-processor-server`

- ca.crt
- tls.crt
- tls.key

## Extra properties in a path

Every property of a path is copied into the Kubernetes Secret, also one that no chart reads. Anyone who may read that Secret sees it, and a volume that mounts the whole Secret without `items` shows it as a file. Keep each path to the names listed above (plus the optional ones below when their feature is on).

## Optional keys

The following keys are not read by the default staging templates. Add them to `university/connections` only when the feature is on:

- `keda-postgresql-url` — required only when the KEDA PostgreSQL trigger is enabled.
- `backup-database-url` — required only when database backups are enabled.

## Operational Notes

- External Secrets Operator itself is **not** installed by this directory; `ClusterSecretStore/vault-store` and its CRDs must already exist in the cluster.
- Live secret synchronization against the secret store requires a real cluster run.
- `ClusterSecretStore/vault-store` is declared in `k8s/backend/secret-store.yaml`; it authenticates to Vault with the `backend` service account of `k8s/backend/serviceaccount.yaml`.
