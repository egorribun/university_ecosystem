# Restore drill: measuring RPO and RTO

`scripts/restore_drill.py` repeats one disaster-recovery exercise on throwaway
local containers and measures two numbers: how much acknowledged data a restore
loses (RPO) and how long it takes to reach a usable restored service (RTO). It
builds on the paired database/object backup in `scripts/backup_db.py`
([backup runbook](database-backup-restore.md)) and does not replace it.

The drill is prepared for v1.1. Its logic is covered by unit tests that simulate
Docker, PostgreSQL and S3. No paired `run` on a real Docker daemon has been
recorded yet, so this document contains no measured result for it; the first real
run belongs to v1.1 evidence collection. The one real run so far is a
`restore-dump` sample of 2026-12-20 (see [Restore one Compose dump](#restore-one-compose-dump)).

## Targets

The v1.1 backlog in the [MVP master plan](../superpowers/plans/MVP_MASTER_PLAN.md)
(section 12) and the closing paragraph of the backup runbook set the targets the
drill compares against: **RPO 24 hours** and **RTO 30 minutes**, each "on a
documented dataset". No document defines that dataset. The owner has decided the
backup cadence (2026-12-17): **a database backup every 12 hours**, in Compose and
in Helm. The dataset is still a proposal at the end of this runbook; until the
owner decides it, the numbers apply to the drill's synthetic dataset only.

## What one run does

1. **Creates its own targets.** A source PostgreSQL container and two
   S3-compatible containers (source objects, and a backup store that survives the
   disaster) from the images the repository pins in `docker-compose.sandbox.yml`.
   The recovery database is started later, after the disaster. Containers get
   the names `ue-restore-drill-<run>-<role>`, two ownership labels, memory and
   CPU limits, no restart policy and a port published on `127.0.0.1` only.
2. **Prepares the source.** Runs `alembic upgrade head` against the new source
   database, adds the table `restore_drill_writes` and seeds it.
3. **Keeps a writer running during the backup.** One synthetic, append-only
   writer stores an object (create-only), then commits the row that refers to it.
   Every row carries the object's SHA-256 and a Fernet-encrypted field. A write
   enters the writer's ledger only after both steps were acknowledged.
4. **Takes the paired snapshot under load** with
   `backup_paired_snapshot_to_s3`. The database is dumped first and the objects
   are copied afterwards, so objects written in between exist without a row.
   The drill supplies the CLI's source-quiescence attestation on purpose, only
   for this disposable source whose single writer never overwrites or deletes.
   The manifest therefore says `operator_quiesced` although the source was live.
5. **Simulates the disaster.** Stops the writer, reads reference facts from the
   source (Alembic revision, per-table row counts, schema digest, roles) and
   destroys the source containers and volumes.
6. **Recovers (timed).** Starts a fresh database, recreates the source's roles as
   `NOLOGIN` (a real recovery runs `infrastructure/postgres-roles`), creates a
   fresh bucket, runs `restore_paired_snapshot_from_s3` into a new `restore_*`
   database and the new bucket, and reads the restored service once (a query and
   the newest object).
7. **Verifies (not timed)** and **cleans up**, also when a step failed or the run
   was interrupted.

PostgreSQL client tools run inside the pinned PostgreSQL image over the
container's local socket, so no host installation is needed and the client
matches the server. The backup CLI's own functions are wrapped only to time
their steps and to run those tools; they are restored after each call.

## What it refuses

The command line has no option for a database URL, an object-store endpoint, a
bucket or a database name. Nothing outside the run is ever used.

- Every database and object-store address must be a `127.0.0.1` port that this
  run published, and every database and bucket name must be one this run chose.
- Before any removal the drill inspects the resource and requires this run's two
  ownership labels, the planned name and the planned image. A container or
  volume with a matching name but other labels is reported and left alone.
- A planned name that already exists, a remote `DOCKER_HOST`, a remote Docker
  context, a missing local image (nothing is ever pulled) and less than 8 GiB of
  free disk all stop the run before anything is created.
- Secrets (database passwords, object-store keys, Fernet keys) are generated per
  run, reach containers only through the process environment, and are redacted
  from all output and from the report.

## Preparation

- Run on an otherwise idle machine. A stand run, a test run or a build in
  parallel distorts the timings; the report records how many other containers
  were running at the start.
- Docker must be the local daemon, and the two sandbox images must already be
  present (`uv run python -m scripts.restore_drill preflight` checks this).
- Keep at least 8 GiB of free disk. A full disk can hang the Docker daemon.
- Use a clean checkout of the revision under test. The report records the commit
  and marks uncommitted changes.
- Estimates, not measurements: a `smoke` run should take about 5 to 10 minutes
  and a `reference` run about 10 to 25 minutes. Peak memory is capped at about
  2.5 GiB for the containers (1 GiB per database, 768 MiB per object store) and
  is probably 1 to 1.5 GiB in practice, plus about 0.5 GiB for the Python
  process. Peak disk use is probably 1 to 2 GiB.

## Steps

From the repository root, in PowerShell:

```powershell
uv run python -m scripts.restore_drill preflight
uv run python -m scripts.restore_drill run --profile smoke
uv run python -m scripts.restore_drill run --profile reference
```

`preflight` creates nothing. Run `smoke` first; it proves that the machine, the
images and the tool work. `reference` is the proposed dataset.

| Option | Default | Meaning |
| --- | --- | --- |
| `--profile` | `smoke` | `smoke`: 300 rows of 4 KiB. `reference`: 5000 rows of 32 KiB (proposal). |
| `--seed-rows`, `--object-bytes` | from profile | Override the profile; use them to approach the dataset size under study. |
| `--writes-per-second` | 20 | Pace of the live writer. More writes mean more data in the loss window. |
| `--warmup-seconds` | 5 | Writer runs this long before the backup starts. |
| `--disaster-delay-seconds` | 0 | Writer keeps running this long after the backup is committed. |
| `--backup-interval-hours` | 12 | The decided cadence (owner decision 2026-12-17); it only feeds the worst-case RPO. Pass another value to assess one. |
| `--state-dir`, `--report` | temp directory | Where the state file and the JSON report go. An unwritable `--report` location stops the run before anything is created. |

The summary is printed and the full report is written to
`<state-dir>/run-<id>/report.json`. Exit codes:

| Code | Meaning |
| --- | --- |
| 0 | All checks passed and both targets were met. |
| 1 | The drill or a check failed. |
| 2 | Invalid arguments (including an out-of-range option or an unwritable `--report` location), or a guard refused a target. |
| 3 | All checks passed, but the RPO or RTO target was missed. |
| 4 | Cleanup left resources behind, also after an interrupt; their names are printed. |
| 130 | Interrupted (Ctrl-C); cleanup ran first and removed everything. |

An interrupt stops the run like a failure: the drill cleans up, writes the
report with `failure` set to `interrupted by the operator`, and exits with 130,
or with 4 when something could not be removed.

If the process was killed, or a second interrupt stopped the cleanup itself,
finish it with the run id that the drill printed when it started (also the
`run-<id>` directory name). Pass the same `--state-dir` as the run:

```powershell
uv run python -m scripts.restore_drill cleanup --run-id <id> --state-dir <state-dir>
```

Cleanup reads the state file, which the drill writes before it creates each
resource, and removes only resources that carry that run's labels. Without the
state file it refuses. The default state directory is `ue-restore-drill` under
the operating system's temporary directory, which a reboot or a temp cleaner can
empty, so give `--state-dir` a durable path when a run may outlive the session.

## Restore one Compose dump

`restore-dump` is the drill for the application dumps that the Compose `db-backup`
service writes (see the [sidecar section](database-backup-restore.md#compose-database-backup-sidecar)
of the backup runbook). It takes one dump file instead of a paired snapshot, so it
starts no object store and no writer:

```powershell
uv run python -m scripts.restore_drill restore-dump --dump .\university-<stamp>.dump
```

It needs the pinned PostgreSQL image locally and the dump with its `.sha256` file
beside it, copied off the host as the backup runbook describes. `--state-dir` and
`--report` work as for `run`; the command accepts no database URL and no other
target. One run:

1. Checks that the file is non-empty and that its SHA-256 equals the value in
   `<dump>.sha256`. A missing, malformed or mismatching checksum file stops the run
   before anything is created: a copy that cannot be verified is not restored.
2. Starts a disposable PostgreSQL container (stage `provision_database`).
3. Restores the archive (stage `restore_dump`) with the options of
   `scripts/backup_db.py restore`: `pg_restore --list`, `createdb restore_drill_<id>`,
   `pg_restore --exit-on-error --no-owner --no-privileges`. The disposable server
   gets the role `ue_migrator` first (a `NOLOGIN` superuser, like production's
   migration role) and the restore runs `--role=ue_migrator`, so the restored
   objects belong to it and not to the bootstrap login.
4. Reads the restored database (stage `usable_probe`): at least one table besides
   `alembic_version` must hold a row.
5. Checks `alembic_revision_known` (every restored revision belongs to this
   repository's migration history; a dump behind the head passes and is reported as
   behind, because the `migrations` service upgrades it at start), `schema_present`
   and `rows_present`, and records the exact row count of every table in the report
   (`profile.table_row_counts`) so an operator can compare tables with the source.
6. Removes the container and its volume.

The RTO is the sum of the three stages against the 30-minute target. RPO is not
measured, because a dump holds no record of the writes made after it: the report
says `rpo_target=not_measured` and the exit code ignores it. Exit codes: 0 all checks
passed and the RTO target was met; 1 a check or the restore failed; 2 invalid
arguments, a missing `--dump` file, or a refused target; 3 the RTO target was
missed; 4 cleanup left resources behind (finish with `cleanup`, as above).

A run on 2026-12-20 restored a dump of a sample database (one table, 1234 rows)
written by the sidecar in 16.8 seconds. That shows the tool and the dump format
work together on this host; it says nothing about the size, the roles or the
timing of production data.

## Reading the result

**RPO.** `last write made` is the newest write the writer acknowledged;
`last write present` is the newest write found in the restored database. Their
distance is the observed loss. It is roughly the time the backup needs from its
database dump to its committed manifest, plus `--disaster-delay-seconds`. It is
not the loss to expect in production, because it ignores the time since the
previous backup. The report therefore also derives a worst case:

> worst-case RPO = backup interval + age of the newest preserved write when the
> backup became restorable

The target comparison uses the worst case. With the decided 12-hour cadence the
worst case is 12 hours plus the backup's exposure, which leaves about 12 hours of
headroom under the 24-hour target. A 24-hour cadence cannot meet a 24-hour
target, because the backup itself takes time: `--backup-interval-hours 24`
reports `rpo_target=not_met` with a clean integrity verdict (exit code 3). That
is a finding about the cadence, not a failure of the restore.

**RTO.** The counted stages run in order: `provision_database`,
`bootstrap_roles`, `provision_object_bucket`, `restore_snapshot` and
`usable_probe`. `restore_snapshot` is broken down into `download_verify`,
`preflight_target`, `pg_restore`, `rebase_references`, `upload_objects` and
`other`. Verification time is in the JSON report but not counted: a real recovery
would go live after the first successful read. The RTO is reported only when the
`usable_probe` stage itself succeeded; if a counted stage fails, the report has no
RTO (`rto_target=not_measured`) and the failure explains why.

**Checks.** Each check is a single pass or fail with its evidence.

| Check | What a failure means |
| --- | --- |
| `writer_ran_without_error`, `writer_was_active_during_backup` | The measurement is invalid: the writer failed, or the backup finished before it wrote. |
| `alembic_head` | Restored, source and repository head differ. |
| `rows_contiguous`, `no_rows_the_writer_never_made`, `row_checksums_match_ledger` | The restore has a gap, an invented row or a changed row. |
| `acknowledged_before_backup_are_present` | A write acknowledged before the backup began was lost: data loss beyond the window. |
| `every_row_has_its_object`, `object_checksums_match_rows` | A row refers to a missing or different object. |
| `orphan_objects_explained_by_backup_order` | An object without a row is not newer than the last restored row: not explained by dumping the database first. |
| `restored_object_count_matches_manifest` | The bucket and the manifest disagree. |
| `table_row_counts_match_source`, `schema_matches_source` | Another table or the schema (columns, indexes, constraints) differs from the source. |
| `encrypted_field_*`, `plaintext_not_stored` | The field is unreadable with the right key, readable with a wrong one, unreadable through a key ring that lists another key first, or stored in clear. |

A run is evidence for its own source revision, profile and the Docker host only.
Attach the report and the commit to the release or audit record.

## What the drill does not prove

- That production data or infrastructure can be restored. The dataset is
  synthetic and small, and the Alembic schema is empty apart from the drill's
  own table, so application tables are compared by count and structure only.
- Everything in the `not_measured` list of each report: detection and decision, retrieval of
  the real key rings, application roles and grants, application start, DNS,
  ingress and TLS, transfer from a remote backup location, and real
  infrastructure provisioning.
- That the production encryption keys are available and correct. The drill uses
  the same primitive (Fernet and MultiFernet) with keys it generates.
- That the application can use the restored database. The backup CLI dumps with
  `--no-owner --no-privileges`; ownership and grants for the application roles
  come from the role bootstrap, which the drill replaces with `NOLOGIN` roles.
- Behaviour with a writer that updates or deletes, or that commits a row before
  its object is stored; the order the drill assumes is object first, row second.
- That backups are taken every 12 hours. The Helm cron job is scheduled at
  `0 2,14 * * *` (02:00 and 14:00 in the cluster's cron time zone), but it writes
  a separate, simpler dump than the one the paired drill restores. The Compose
  `db-backup` sidecar dumps at 02:00 and 14:00 Moscow time and `restore-dump`
  restores its application dumps, but neither run proves that backups work on the
  production host today: that is the container health status, the logs and the
  [backup metrics and alerts](database-backup-restore.md#metrics-and-alerts).
  `snapshot` still requires the operator to quiesce writers.
- That a `restore-dump` run restores production data. It restores the file it is
  given, on a throwaway server, without the real roles, grants, extensions
  other than those in the pinned image, object storage or the application.
- That a whole Compose backup restores: the SpiceDB and Temporal dumps, the file
  backup and the off-host copy are not covered by any drill command. Their restore
  is the manual
  [procedure of the backup runbook](database-backup-restore.md#restore-into-the-production-stack),
  which should be rehearsed on a disposable copy.

## In a real incident

Do not run the drill during an incident. Use the procedures in the
[backup runbook](database-backup-restore.md) and use the drill's stages as the
checklist to time:

1. Stop application writers and keep the damaged source untouched for
   investigation. Never restore over it.
2. Pick the newest paired manifest that reads back completely; the manifest is
   the commit marker, and everything written after its dump is lost.
3. Provision a fresh PostgreSQL server and a fresh bucket with an empty prefix.
4. Create the cluster roles (`infrastructure/postgres-roles`) before restoring.
5. Run `restore-snapshot` into a new `restore_*` database and the new bucket.
6. Verify: Alembic head, table counts, a sample of objects by SHA-256, and that
   encrypted fields decrypt with the key rings from the secret provider.
7. Grant the application roles, point the application at the restored targets
   and watch health checks, logs and metrics.
8. Write down the time of each step and the time of the newest restored write.
   A recovery without timings cannot support an RPO or RTO claim.

## Decisions

- **Cadence (owner decision, 2026-12-17).** Database backups run every 12 hours
  in Compose and in Helm. With the 24-hour RPO target, a daily backup could not
  meet it; 12 hours leaves headroom for the backup's own duration. The Helm cron
  job is set to `0 2,14 * * *`. Both are described in the
  [backup cadence](database-backup-restore.md#backup-cadence) section of the
  backup runbook.
- **Compose backups (owner decision, 2026-12-20).** The production Compose stack
  runs a `pg_dump` sidecar (`db-backup`) at 02:00 and 14:00 Moscow time and keeps
  the newest 14 dumps (7 days) on a named volume, "verified through the restore
  drill": `restore-dump` restores the application dumps. See the
  [sidecar section](database-backup-restore.md#compose-database-backup-sidecar).
- **Compose backup scope (owner decision, 2026-12-22).** The application, SpiceDB
  and Temporal databases and the uploaded files are backed up, with a dedicated
  read-only database login, metrics with an alert rule, and an off-host copy that
  stays off until the operator configures it.

## Proposals awaiting an owner decision

These are proposals, not decisions.

- **Reference dataset.** The `reference` profile (5000 rows and objects of 32 KiB,
  about 160 MiB) as the "documented dataset" for the 24-hour and 30-minute
  targets, until a representative production-sized dataset is agreed.
- **Live snapshot mode.** `snapshot` requires an operator attestation that writers
  are quiesced, which a scheduled backup cannot give. The Compose services back
  up the databases and then the files without quiescing, which gives no single
  recovery point. This
  decides whether a paired database and object snapshot can run on the 12-hour
  cadence: a distinct, documented mode for append-ordered, non-quiesced snapshots
  would let it run without stopping writers twice a day and would make the
  drill's own attestation unnecessary.
