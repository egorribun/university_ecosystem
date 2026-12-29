# Restore drill: measuring RPO and RTO

`scripts/restore_drill.py` repeats one disaster-recovery exercise on throwaway
local containers and measures two numbers: how much acknowledged data a restore
loses (RPO) and how long it takes to reach a working restored application (RTO).
It builds on the paired database/object backup in `scripts/backup_db.py`
([backup runbook](database-backup-restore.md)) and does not replace it.

The drill is prepared for v1.1. Its logic is covered by unit tests that simulate
Docker, PostgreSQL, S3 and the backend process. No paired `run` on a real Docker
daemon has been recorded yet, so this document contains no measured result for
it; the first real run belongs to v1.1 evidence collection. The one real run so
far is a `restore-dump` sample of 2026-12-20 (see
[Restore one Compose dump](#restore-one-compose-dump)).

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
   database, adds the table `restore_drill_writes` and seeds it, plus one
   disposable tenant and group row for the row-level security check.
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
6. **Recovers (timed).** Runs in order: `provision_database` (starts a fresh
   database), `provision_object_bucket` (creates a fresh bucket),
   `restore_snapshot` (runs `restore_paired_snapshot_from_s3` into a new
   `restore_*` database and the new bucket), `bootstrap_roles` (runs the
   repository's own `infrastructure/postgres-roles/bootstrap-app-roles.sql` and
   `bootstrap-narrow-grants.sql` inside the recovery container with passwords
   passed only via environment variables, never command-line arguments; those
   scripts enforce column-level grants, leaf-partition revocations, and
   sequence, schema, database, and default privileges inside PostgreSQL at
   bootstrap time), `usable_probe` (queries the restored database as `ue_app`
   and checks the newest object), and `start_application` (starts
   `uvicorn app.main:app` under `ENVIRONMENT=testing` against the restored
   database using `ue_app` via `DATABASE_URL_FILE` — with in-memory cache and
   rate limiting, embedded outbox worker, partition management, and OTel
   disabled, development-mode config validators relaxed, and the lifespan
   Alembic head check bypassed in testing — until `GET /health/ready` answers
   HTTP 200 with `{"status": "ready"}`).
7. **Verifies (not timed)** the restored data and the Alembic revision
   explicitly (`alembic_head` in `run`, `alembic_revision_known` in
   `restore-dump`), checks roles and memberships against
   `infrastructure/postgres-roles/bootstrap-app-roles.sql`, re-verifies
   table-level `SELECT`, `INSERT`, `UPDATE`, `DELETE`, and `TRUNCATE` grants on
   non-partition `public` tables against the rules parsed from
   `bootstrap-app-roles.sql` and `bootstrap-narrow-grants.sql` (in addition to
   the scripts' own bootstrap-time guards), confirms `/health/ready` answered
   200, and proves row-level security for `ue_app` (one read with
   `app.current_tenant` set returns the seeded group row, or in `restore-dump`
   an existing `public.groups` row with a non-null `tenant_id` when present and
   a throwaway row otherwise; the same read without a tenant returns nothing).
   Cleanup always stops the backend process, deletes its temporary secret files
   (`app-database-url.secret`, `app-secret-key.secret`, `app-jwt-rs256.pem`)
   and `app.log`, and removes containers and volumes — also after a failure or
   interrupt. `cleanup --run-id <id>` also removes any leftover application
   secret files and log from the run directory.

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
- Secrets (database and role passwords, object-store keys, Fernet keys, and
  ephemeral application keys) are generated per run. Container secrets reach
  containers only through the process environment, role passwords reach `psql`
  only via environment variables, and ephemeral application keys reach the
  backend only via private `0600` files referenced by `*_FILE` environment
  variables — never via command-line arguments, logs, or reports. All secrets
  are redacted from output and reports.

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
resource, removes only resources that carry that run's labels, and removes any
leftover `app-*.secret`, `app-jwt-rs256.pem`, and `app.log` files from the run
directory even if Docker reports leftovers. A `SIGKILL`-orphaned `uvicorn`
process is not tracked in `state.json` and must be stopped manually if one
survives. Without the state file it refuses. The default state directory is
`ue-restore-drill` under the operating system's temporary directory, which a
reboot or a temp cleaner can empty, so give `--state-dir` a durable path when a
run may outlive the session.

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
4. Runs the repository's `infrastructure/postgres-roles/bootstrap-app-roles.sql`
   and `bootstrap-narrow-grants.sql` inside the container (stage
   `bootstrap_roles`), passing passwords only via environment variables.
   Those scripts enforce column-level grants, leaf-partition revocations, and
   sequence, schema, database, and default privileges inside PostgreSQL.
5. Reads exact row counts across every `public` table (including
   `data_access_logs` partitions revoked from `ue_app`) as the disposable
   admin login (stage `usable_probe`): at least one table besides
   `alembic_version` must hold a row. `start_application` and the verification
   checks below then exercise `ue_app` directly.
6. Starts `uvicorn app.main:app` under `ENVIRONMENT=testing` against the
   restored database using `ue_app` via `DATABASE_URL_FILE` (with in-memory
   cache and rate limiting, embedded outbox worker, partition management, and
   OTel disabled, development-mode config validators relaxed, and the lifespan
   Alembic head check bypassed in testing) until `GET /health/ready` answers
   HTTP 200 with `{"status": "ready"}` (stage `start_application`).
7. Checks `alembic_revision_known` explicitly (every restored revision belongs
   to this repository's migration history; a dump behind the head passes and is
   reported as behind, because the `migrations` service upgrades it at start),
   `schema_present` and `rows_present`, records the exact row count of every
   table in the report (`profile.table_row_counts`) so an operator can compare
   tables with the source, and verifies `roles_match_bootstrap`,
   `grants_match_bootstrap`, `application_health_ready`, and
   `row_level_security_enforced_for_ue_app`. For
   `row_level_security_enforced_for_ue_app`, the drill uses an existing
   `public.groups` row with a non-null `tenant_id` when present; otherwise, if
   `tenants` and `groups` exist, it seeds one throwaway probe tenant and group
   row after recording `profile.table_row_counts` so row-level security can be
   checked against real policies.
8. Stops the backend process, deletes its temporary secret files
   (`app-database-url.secret`, `app-secret-key.secret`, `app-jwt-rs256.pem`) and
   `app.log`, and removes the container and its volume.

The RTO is the sum of the five counted stages (`provision_database`,
`restore_dump`, `bootstrap_roles`, `usable_probe`, `start_application`) against
the 30-minute target. RPO is not measured, because a dump holds no record of the
writes made after it: the report says `rpo_target=not_measured` and the exit
code ignores it. Exit codes: 0 all checks passed and the RTO target was met; 1 a
check or the restore failed; 2 invalid arguments, a missing `--dump` file, or a
refused target; 3 the RTO target was missed; 4 cleanup left resources behind
(finish with `cleanup`, as above).

A run on 2026-12-20 restored a dump of a sample database (one table, 1234 rows)
written by the sidecar in 16.8 seconds, before role bootstrap, application
startup and row-level security checks were added. That showed the tool and the
dump format work together on this host; it says nothing about the size or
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

**RTO.** For `run`, the counted stages run in order: `provision_database`,
`provision_object_bucket`, `restore_snapshot`, `bootstrap_roles`,
`usable_probe` and `start_application`. `restore_snapshot` is broken down into
`download_verify`, `preflight_target`, `pg_restore`, `rebase_references`,
`upload_objects` and `other`. Uncounted stages (such as verification) appear
under `other_stages` with their durations in the console summary and the JSON
report: a real recovery would go live once `/health/ready` returns 200. The RTO
is reported only when `start_application` itself succeeded; if a counted stage
fails, the report has no RTO (`rto_target=not_measured`) and the failure
explains why.

**Checks.** Each check is a single pass or fail with its evidence.

| Check | What a failure means |
| --- | --- |
| `writer_ran_without_error`, `writer_was_active_during_backup` | The measurement is invalid: the writer failed, or the backup finished before it wrote. |
| `alembic_head` | Restored, source and repository head differ (checked explicitly because the lifespan Alembic head check is bypassed under `ENVIRONMENT=testing`). |
| `rows_contiguous`, `no_rows_the_writer_never_made`, `row_checksums_match_ledger` | The restore has a gap, an invented row or a changed row. |
| `acknowledged_before_backup_are_present` | A write acknowledged before the backup began was lost: data loss beyond the window. |
| `every_row_has_its_object`, `object_checksums_match_rows` | A row refers to a missing or different object. |
| `orphan_objects_explained_by_backup_order` | An object without a row is not newer than the last restored row: not explained by dumping the database first. |
| `restored_object_count_matches_manifest` | The bucket and the manifest disagree. |
| `table_row_counts_match_source`, `schema_matches_source` | Another table or the schema (columns, indexes, constraints) differs from the source. |
| `encrypted_field_*`, `plaintext_not_stored` | The field is unreadable with the right key, readable with a wrong one, unreadable through a key ring that lists another key first, or stored in clear. |
| `roles_match_bootstrap` | Restored roles or memberships do not match `infrastructure/postgres-roles/bootstrap-app-roles.sql`. |
| `grants_match_bootstrap` | Table-level `SELECT`, `INSERT`, `UPDATE`, `DELETE`, or `TRUNCATE` privileges on non-partition `public` tables do not match the rules parsed from `bootstrap-app-roles.sql` and `bootstrap-narrow-grants.sql` (column-level grants, leaf-partition revocations, and sequence, schema, database, and default privileges are enforced inside PostgreSQL by those scripts at bootstrap time). |
| `application_health_ready` | The backend started under `ENVIRONMENT=testing` with `ue_app` did not return HTTP 200 with `{"status": "ready"}` from `GET /health/ready`. |
| `row_level_security_enforced_for_ue_app` | As `ue_app`, reading with `app.current_tenant` set failed to return the probed group row (the seeded row in `run`, or in `restore-dump` an existing `public.groups` row with a non-null `tenant_id` when present and a throwaway row seeded after recording `profile.table_row_counts` otherwise), or reading without a tenant returned a row. |

A run is evidence for its own source revision, profile and the Docker host only.
Attach the report and the commit to the release or audit record.

## What the drill does not prove

- That production data or infrastructure can be restored. The dataset is
  synthetic and small, and the Alembic schema is empty apart from the drill's
  own table, so application tables are compared by count and structure only.
- Everything in the `not_measured` list of each report: detection and decision,
  retrieval of the real key rings, DNS, ingress, TLS, gateway, workers,
  frontend services, transfer from a remote backup location, and real
  infrastructure provisioning. The backend readiness start runs under
  `ENVIRONMENT=testing` and does not exercise production-mode startup checks
  (`ENVIRONMENT=production`), DNS, ingress, TLS, gateway, workers, or frontend
  services.
- That the production encryption keys are available and correct. The drill uses
  the same primitive (Fernet and MultiFernet) with keys it generates.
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
  given on a throwaway server with the repository's role bootstrap and backend
  API, without production data, real key rings, extensions other than those in
  the pinned image, object storage, gateway, workers or frontend services.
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
- **Working-application restore (owner decision, 2026-12-29).** A system counts as restored only when the application works with it: real roles and grants are restored through `infrastructure/postgres-roles`, the backend starts with login `ue_app`, `/health/ready` answers 200, row-level security is active for `ue_app`, and RTO is measured to that point.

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
