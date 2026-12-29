# Rejected-upload quarantine

Rejected payloads use the private `quarantine/` storage namespace. A durable
PostgreSQL ledger reserves bytes before each write and serializes admission
for workers sharing a storage scope. Exhausted quota or unsafe storage inventory
prevents persistence; the upload still receives its original rejection.

## Configuration

| Variable                                    | Default      | Purpose                                         |
| ------------------------------------------- | ------------ | ----------------------------------------------- |
| `STORAGE_QUARANTINE_QUOTA_BYTES`            | `1073741824` | Maximum charged payload bytes per storage scope |
| `STORAGE_QUARANTINE_RETENTION_DAYS`         | `7`          | Retention after an acknowledged stored write    |
| `STORAGE_QUARANTINE_SWEEP_INTERVAL_SECONDS` | `300`        | API-process cleanup interval                    |
| `STORAGE_QUARANTINE_INVENTORY_PAGE_SIZE`    | `100`        | Bounded bootstrap page size                     |
| `STORAGE_QUARANTINE_SCOPE_ID`               | Empty        | Shared scope override for storage aliases       |

Use the same scope override for all writers addressing one physical store
through different filesystem paths or S3 endpoint aliases. The override is
hashed before persistence. Inventory must complete before admitting new writes;
malformed keys, missing protocol fields, or unsafe entries keep admission closed.

## Capacity and retention

`pending`, `stored`, and `deleting` rows all consume quota. Both acknowledged `stored` writes (after `STORAGE_QUARANTINE_RETENTION_DAYS`)
and `pending` reservations (after a 15-minute lease) expire automatically and
move to `deleting`;
their charge is released only after verified absence of the exact managed key.
Unknown deletion outcomes retain the charge and can be retried by the sweeper.

The sweeper releases the charge of an expired `pending` reservation after one
verified absence. The 15-minute lease is meant to outlast every storage write; an
upload that still arrives later is neither tracked nor charged. Age or a single
HEAD/list result alone does not justify releasing a row by hand. For operator
reconciliation, first fence and drain
all writers and outstanding remote requests, preserve the ledger and inventory
evidence, and establish the exact object's final state. There is no automated
pending-release command. Do not delete rows merely to restore upload capacity;
escalate for a reviewed, fenced reconciliation procedure.

The quota covers payload bytes in the managed namespace, not database metadata,
filesystem allocation overhead, or other bucket contents. S3 quarantine requires
confirmed disabled bucket versioning; enabled, suspended, and unknown versioning
states refuse persistence. Historical object versions are outside this quota.

## Deployment boundary

The quarantine ledger is included in baseline `202611020000`; the historical
`202610200001` revision is no longer available. Initialize a fresh, empty,
quiescent PostgreSQL database through the dedicated `migrations` service before
starting API processes. Keep application writers and other migrators/schema
changes stopped. Extra non-system namespaces and existing objects in `public`,
including objects owned by preinstalled extensions, are rejected. Normal empty
Alembic version bookkeeping is allowed; an arbitrary preexisting
`alembic_version` relation is not validated by this exception. Follow the
[deployment guide](../DEPLOY.en.md#database-migrations).
There is no upgrade path from a pre-squash database; do not stamp it to the
baseline. See [ADR-051](../adr/ADR-051-mvp-migration-baseline-squash.md).

Downgrade below the baseline is refused. Any rollback or recovery must preserve
the quarantine ledger and fence pre-ledger writers, so objects that may still
exist remain charged. This runbook authorizes no production cutover or manual
database edit.

The filesystem backend requires a trusted application/deployment write boundary
on the static volume. Existing path and symlink checks do not provide atomic
protection against a hostile local process concurrently renaming entries or
swapping symlinks. Do not enable quarantine persistence on a volume writable by
untrusted local actors until that stronger boundary is established.

Code, tests, and current acceptance limits are tracked in the
[audit register](../audits/AUDIT-2026-10.md) and [MVP status](../superpowers/plans/STATUS.md).
