# Audit chain verification

The domain events in `stored_events` form one signed hash chain per aggregate,
and `audit_chain_heads` keeps a signed mark of each chain's newest record
([ADR-068](../adr/ADR-068-signed-audit-chain-head.md)). The notifications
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
its other metrics, and the chains it found faulty as
`ue_audit_chain_faulty_chains{part="records"}` and `{part="head_marks"}`. It logs
counts only. A check that fails publishes nothing and is repeated after an hour.

The check reads one chain after another, a page of records at a time, so its
memory does not grow with the number of chains and its time grows with the
number of records. On a developer machine a million records in 500 000 marked
chains took 41 seconds and added about 40 MiB to the process.

Prometheus judges it ([audit-chain.yaml](../../infrastructure/observability/alerts/audit-chain.yaml));
Grafana shows the alerts under Alerting. No e-mail is sent.

| Alert | Meaning | What to do |
| --- | --- | --- |
| `AuditChainDamaged` | the newest complete check found damage | run `verify` for the chain names and follow the next section |
| `AuditChainDamageGrew` | more chains are faulty than at an earlier check of the last 7 days: there is new damage beside a known one | run `verify` and compare the chain names with what is already known |
| `AuditChainCheckStale` | no complete check for 36 hours | find `Audit chain check failed` in the worker logs and remove the cause |

`docker compose restart notifications-worker` checks again after a minute, and
an `intact` result clears the alerts.

The Helm chart deploys `notifications-worker` by default
(`notificationsWorker.enabled: true`), so a Kubernetes installation runs the
nightly check unless that worker is disabled; otherwise run `verify` there.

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

### No command accepts a fault

`mark` never writes over a mark that disagrees with its chain, never replaces a
mark that is gone and never marks a chain whose records do not verify. Restore
the records, or the chain's row of `audit_chain_heads`, from a backup; until
then the chain stays reported.

## Upgrade and rollback

- The upgrade adds an empty table and an index; old chains are "not yet marked",
  which is not a fault. Run `mark` once afterwards, so they are protected without
  waiting for their next change.
- An earlier release does not start on a database at or past revision `202612270030`
  (outside development it requires its own migration head), so rolling back the
  application means downgrading the database, which drops the marks. Stop the
  application, save the marks, then downgrade with the images of the release you
  are leaving, because the earlier ones do not hold its revisions.
  The revision to go back to is `202612140001` for release 1.0.1 and
  `202612130001` for 1.0.0 ([DEPLOY](../DEPLOY.en.md#database-migrations)).

  ```bash
  # Before the downgrade.
  docker compose exec -T postgres sh -c 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" \
    --data-only --rows-per-insert=1000 --on-conflict-do-nothing \
    --table=public.audit_chain_heads' > audit-chain-heads.sql
  docker compose run --rm migrations alembic downgrade <revision>
  ```

- After the next upgrade load them before the application starts, then run
  `mark`:

  ```bash
  # After `docker compose run --rm migrations`, before `docker compose up -d`.
  docker compose exec -T postgres sh -c 'psql -v ON_ERROR_STOP=1 -1 \
    -U "$POSTGRES_USER" -d "$POSTGRES_DB"' < audit-chain-heads.sql
  ```

  A write before the load leaves the mark of its chain behind, and `mark` moves
  it; on a chain that only `mark` had marked it makes a new mark, which the load
  keeps. Without the saved marks every chain written with one stays `missing`.
- Records that an earlier release added have no mark flag; `verify` counts the
  marks behind the newest record and `mark` moves them.

## Signing keys

The marks use `AUDIT_LOG_SECRET` like the records: the first key signs, every
listed key verifies. When you add a key, give it to every instance as a
verification key before it becomes the first one; an instance that cannot verify
a mark leaves it where it is. Do not remove a key while records or marks signed
with it remain.
