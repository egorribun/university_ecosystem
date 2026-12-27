# Audit chain verification

The domain events in `stored_events` form one signed hash chain per aggregate,
and `audit_chain_heads` keeps a signed mark of each chain's newest record
([ADR-064](../adr/ADR-064-signed-audit-chain-head.md)). The notifications
worker checks them every night; you can also run the check yourself.

## Commands

Run them in the `migrations` service, which has the database owner login and
`AUDIT_LOG_SECRET`. On a production stand add the same `--profile prod` and `-f`
files that you deploy with (see [DEPLOY](../DEPLOY.en.md#database-migrations)).

```bash
# Check every chain and every mark.
docker compose run --rm migrations python -m app.management.audit_chain verify

# Once after the upgrade: mark the chains written before the marks existed.
docker compose run --rm migrations python -m app.management.audit_chain mark
```

`verify` also works with the application's `ue_app` login. It reads one snapshot
and changes nothing.

Exit status: `0` nothing is wrong; `1` a chain or a mark is at fault, or `mark`
skipped a chain.

A rollback of the whole database is not noticed by the marks.

## Nightly check

`notifications-worker` runs the check of `verify`, on one read-only snapshot, a
minute after it starts and then every night at 02:00 UTC. A database lock leaves
it to one replica. It serves the time of the last complete check as
`ue_audit_chain_check_timestamp_seconds{result="intact"}` (or `"damaged"`) with
its other metrics, and logs counts only. A check that fails publishes nothing
and is repeated after an hour.

Prometheus judges it ([audit-chain.yaml](../../infrastructure/observability/alerts/audit-chain.yaml));
Grafana shows the alerts under Alerting. No e-mail is sent.

| Alert | Meaning | What to do |
| --- | --- | --- |
| `AuditChainDamaged` | the newest complete check found damage | run `verify` for the chain names and follow the next section |
| `AuditChainCheckStale` | no complete check for 36 hours | find `Audit chain check failed` in the worker logs and remove the cause |

`docker compose restart notifications-worker` checks again after a minute, and
an `intact` result clears the alerts.

The Helm chart has no notifications worker, so a Kubernetes installation has no
nightly check: run `verify` there.

## When something is reported

Do not repair first. Keep a backup of the current database, then find out what
happened.

| Report | Usual causes | What to check |
| --- | --- | --- |
| `shortened` | records removed; only some tables restored | restore history, database audit logs, who has owner access |
| `outdated` | a mark put back to an earlier value; only `audit_chain_heads` restored | as above |
| `missing` | marks removed; the migration was downgraded and upgraded again | the migration history |
| `invalid_signature` | a mark altered or moved; an instance signed with a key this one does not have | the `AUDIT_LOG_SECRET` list of every instance |
| `BROKEN chain at event …` | a record altered, a gap, or a removed start | the named event |

The application keeps writing to a chain with a fault: new records link to what
is there, and the mark is left as it is (on the removed record, on the earlier
record that was put back, or missing), so the chain keeps being reported. If the
records can be restored from a backup, restore them.

### Accept an explained fault

Only after the cause is known and recorded. As the schema owner, delete the mark
of that one chain and let the controlled step write a new one:

```sql
DELETE FROM public.audit_chain_heads
 WHERE aggregate_type = 'grade' AND aggregate_id = '<id>';
```

```bash
docker compose run --rm migrations \
  python -m app.management.audit_chain mark --accept-missing-marks
```

`--accept-missing-marks` marks **every** chain whose mark is gone, so run
`verify` first and make sure you accept each `missing` line it prints. A chain
whose records do not verify is never marked.

After a downgrade and a new upgrade of revision `202612270001` every chain
written with a mark is `missing`: run the same command.

## Upgrade and rollback

- The upgrade adds an empty table; old chains are "not yet marked", which is not
  a fault. Run `mark` once afterwards, so they are protected without waiting for
  their next change.
- An earlier release keeps working against the new schema and writes records
  without marks. `verify` counts the marks behind the newest record; `mark`
  moves them.
- Rolling back the application needs no database change.

## Signing keys

The marks use `AUDIT_LOG_SECRET` like the records: the first key signs, every
listed key verifies. When you add a key, give it to every instance as a
verification key before it becomes the first one; an instance that cannot verify
a mark leaves it where it is. Do not remove a key while records or marks signed
with it remain.
