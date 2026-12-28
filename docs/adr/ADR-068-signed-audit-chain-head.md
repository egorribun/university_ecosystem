# ADR-068: Signed head mark of each audit hash chain

## Status

Accepted (owner decision, 2026-12-22).

## Date

2026-12-26

## Context

`stored_events` keeps one HMAC hash chain per aggregate: each record carries its
sequence number and the hash of the record before it, signed with
`AUDIT_LOG_SECRET`. Verification notices a changed record, a gap in the middle
and a removed start. It did not notice records removed from the **end**: what is
left still links up. Someone with write access to the database could take back
the newest changes of a grade or a schedule without a trace.

## Decision

### The mark

`audit_chain_heads` holds one row per chain: `aggregate_type`, `aggregate_id`,
`last_sequence`, `last_hash` and `signature`. The signature is
`h1:` + HMAC-SHA256 over the canonical JSON of the purpose, version, chain,
sequence and hash, so a mark can neither be written without the key nor moved
to another chain. The first key of `AUDIT_LOG_SECRET` signs; every configured
key verifies.

A record written together with its mark carries `_audit_head_mark` in its signed
metadata. A chain that holds such a record must have a mark, so removing the
mark along with the records is reported too.

### Writing

The record and its mark are written in one transaction, under the advisory lock
that already serialises appends to the chain, so there is no new lock order. A
set of chains takes its locks in one sorted order, as before.

The record links to the newest record exactly as before. The chain gets its first
mark when none of its records was written with one. An existing mark moves to the
new record only when it verifies, the chain still holds the record it names and no
newer record was written with a mark. Otherwise the record is written without the
flag and the mark is left as it is, or left missing: later writes must not hide
what verification reports.

### Who may write a mark

On PostgreSQL:

- `ue_app` and `ue_worker` have `SELECT`, `INSERT` and `UPDATE` of
  `last_sequence`, `last_hash` and `signature`; no `DELETE`, no `TRUNCATE`
  (`infrastructure/postgres-roles/bootstrap-narrow-grants.sql`).
- A trigger lets a role that is not a member of the table owner write a row only
  for a record that **the same transaction** wrote (savepoints included), and
  only forward. Rewriting the delivery columns of an old record counts as
  writing it; such a mark still needs the signing key to verify.
- The schema owner is exempt. It marks the existing chains and repairs after an
  incident.

The trigger and the grants limit a stolen runtime login. They do not limit the
owner or a superuser.

### Verification

`verify_chain_integrity` and `python -m app.management.audit_chain verify`
report a chain when:

| Fault | Meaning |
| --- | --- |
| `invalid_signature` | the mark was altered, moved, or signed with a key that is not configured |
| `shortened` | the chain no longer holds the record the mark names |
| `outdated` | a record written with a mark is newer than the mark: an earlier mark was put back |
| `missing` | the chain holds records written with a mark, but has no mark |

A chain without a mark and without such a record was written before this
decision. It is **not yet marked**, never a fault, and gets its mark with its
next record or through `audit_chain mark`, which the schema owner runs and which
marks only chains that verify.

`notifications-worker` runs the same check after its start and every night on a
read-only snapshot. It publishes the time of the last complete check with its
result and the number of faulty chains; Prometheus alerts on damage, on more
faulty chains than earlier in the week and on 36 hours without a complete check
([runbook](../runbooks/audit-chain.md#nightly-check)).

The check reads the chain records chain by chain through the partial index
`ix_stored_events_chain_order`, a page at a time, and judges a chain's mark when
the chain ends, so it holds one page and the state of one chain. Marks whose
chain has no record left are found by a query of their own.

## What it protects against

- Removal of the newest records of a marked chain, of all its records, or the
  stripping of their chain fields.
- Removal of a mark together with records, while any remaining record was
  written with a mark.
- A stolen `ue_app` or `ue_worker` login: it cannot delete, rename, rewind or
  forge a mark, and cannot mark an older record.

## What it does not protect against

- Anyone who holds `AUDIT_LOG_SECRET`, which includes a compromised application
  process.
- A database owner who removes records and puts back an earlier mark that they
  saved, or removes the mark and every record written with one.
- A rollback of the whole database is not noticed by the marks.
- Records removed before their chain got its first mark.
- Records written by a release without the marks (during a rolling update or
  after an application rollback) until the chain's next write or the next
  `mark`.
- `data_access_logs`, the access journal of the admin UI: its rows are signed one
  by one and are not a chain, so a removed row is not noticed.
- Unchained outbox rows of `stored_events`.

## Consequences

- One more read and one upsert per audited write.
- Chain records are also the outbox rows. Delivery changes only columns that are
  not signed, and a mark is written only when a record is inserted.
- Neither `stored_events` nor the marks are tenant-scoped in the database; the
  tenant is in each record's signed metadata, and a mark holds no tenant data.
- Marks use the audit keys, so a key cannot be retired while a mark signed with
  it remains, as for records.
- Removing old records at the **start** of a chain does not touch its mark. The
  chain check already reports a removed start; a future retention of
  `stored_events` needs a signed start mark of its own, and removing a whole
  chain needs the owner to remove its mark.
- Downgrading the migration drops the marks. After a later upgrade the chains
  written with a mark are reported as `missing` until their marks are loaded
  again from a copy ([runbook](../runbooks/audit-chain.md#upgrade-and-rollback)).
- No command accepts a fault: a reported chain stays reported until its records
  or its mark are restored.
