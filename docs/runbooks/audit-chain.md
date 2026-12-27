# Audit chain verification

The domain events in `stored_events` form one signed hash chain per aggregate,
and `audit_chain_heads` keeps a signed mark of each chain's newest record
([ADR-064](../adr/ADR-064-signed-audit-chain-head.md)). Nothing in the product
checks them on a schedule: run the check yourself.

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
skipped a chain; `3` the database agrees with itself but holds less than the
checkpoint.

## Checkpoints

A database restored to an earlier time is consistent, so `verify` alone accepts
it. Keep checkpoints **outside the database and its backups**, for example after
each backup, and compare against the newest one after every restore.

```bash
# Write a signed checkpoint (only when nothing is wrong). The directory must be
# writable by the container's user.
docker compose run --rm -v "$PWD/audit-checkpoints:/checkpoints" migrations \
  python -m app.management.audit_chain verify \
  --write-checkpoint /checkpoints/checkpoint.json

# Compare the database with it.
docker compose run --rm -v "$PWD/audit-checkpoints:/checkpoints" migrations \
  python -m app.management.audit_chain verify \
  --checkpoint /checkpoints/checkpoint.json
```

A checkpoint holds aggregate identifiers, sequence numbers and record hashes, no
payloads. It is signed, so it cannot be edited unnoticed, but it can be replaced
by an older one: keep the history where the database administrator cannot write.

## When something is reported

Do not repair first. Keep a backup of the current database, then find out what
happened.

| Report | Usual causes | What to check |
| --- | --- | --- |
| `BEHIND CHECKPOINT` (status 3) | the database was restored or rolled back to a time before the checkpoint | the restore history. Without a restore, records were removed |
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
