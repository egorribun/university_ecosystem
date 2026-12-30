# PostgreSQL backup artifact CLI

This runbook covers the versioned logical backup artifact created by
scripts/backup_db.py. It writes a PostgreSQL custom-format dump and a
versioned JSON manifest to the configured S3-compatible endpoint. The manifest
contains the source database name, current Alembic revision(s), UTC timestamp,
dump format, byte size, object key, and SHA-256. It deliberately omits the
database host, username, password, and S3 credentials.

## Environment

Before running the commands, provide these values through the process
environment or the existing secret provider. Never put a connection URL,
password, or access key in command arguments or logs.

- DATABASE_URL: PostgreSQL source connection URL for backup.
- BACKUP_S3_ENDPOINT_URL and BACKUP_S3_BUCKET: required S3 endpoint and bucket.
- S3 endpoints must use HTTPS. For an isolated local/development endpoint only,
  set `BACKUP_S3_ALLOW_HTTP_FOR_LOCAL_DEV=true` to opt in to plain HTTP. With
  that opt-in, the endpoint host must be a loopback address, an RFC1918 IPv4 or
  IPv6 ULA address, or one of the local endpoint names used by the repository:
  `localhost`, `minio`, or `seaweedfs`. Public and link-local addresses (including metadata
  endpoints) and arbitrary DNS names are rejected. Never use HTTP on an
  untrusted network.
- BACKUP_S3_PREFIX: optional key prefix, default database.
- S3 credentials: the standard aioboto3/AWS credential provider chain.
- BACKUP_RESTORE_ADMIN_DATABASE_URL: separate administrative PostgreSQL URL
  used only for restore; it must have permission to create a database.

The script requires pg_dump, pg_restore, and createdb on PATH. Client utility
diagnostics are suppressed so a driver error cannot print connection material.
Database credentials are passed through the PostgreSQL client environment;
database names are separate validated arguments. S3 credentials are never
added to subprocess arguments.

## Create a backup

With the environment already configured:

```powershell
uv run python scripts/backup_db.py backup
```

The command creates a unique .dump object, reads it back to verify its size
and SHA-256, then uploads and reads back the matching manifest. It prints the
manifest object key only after both checks succeed. The default invocation
without a subcommand is equivalent to backup.

## Restore into a new database

Choose a disposable or otherwise isolated PostgreSQL target and configure
BACKUP_RESTORE_ADMIN_DATABASE_URL for that target. Provide a new database
name beginning with restore_; the script refuses a name matching the source
database and refuses to use an existing database.

Restore validates the manifest schema, downloads the referenced dump to a
temporary file, verifies its byte count and SHA-256, checks the custom archive
with pg_restore --list, then creates the new database with createdb and
restores without owner/privilege changes. It never drops databases or replaces
existing data.
If restore fails after database creation, the partial target is left for
operator inspection; use a new target name after resolving it.

Replace the example object key with the exact manifest key printed by the
backup command:

```powershell
uv run python scripts/backup_db.py restore --manifest-key database/university-20260930T123000Z-00000000000000000000000000000000.manifest.json --target-database restore_university_20260930
```

## Create a coordinated database and object snapshot

The `snapshot` command creates schema-v3 paired snapshots. Before invoking it,
pause all application writes to PostgreSQL and the configured application S3
bucket, and keep them paused until the command reports success.

For an owned Core live stand, use its existing private state directory and the
clean checkout at the stand's source SHA. Replace the run directory name below
with the one already assigned to that stand; do not create a new directory:

```powershell
$stateRoot = Join-Path (python -c "import tempfile; print(tempfile.gettempdir())") 'ue-live-acceptance'
$stateDirectory = Join-Path $stateRoot 'run-<replace-with-existing-id>'
uv run python -m scripts.live_stand quiesce --in-place --state-dir $stateDirectory
```

This command verifies the signed owner, Docker daemon, current Compose service
selection and container identities before and after stopping all selected
services except PostgreSQL and object storage (the Compose `minio` service,
running SeaweedFS per [ADR-042](../adr/ADR-042-seaweedfs-default-object-storage.md)).
Both stores must remain running and
healthy. It preserves the owner marker and data volumes. Missing, duplicated or
changed containers, unhealthy stores, a failed stop or a service still running
cause a nonzero result; the command does not restart services after failure.
Investigate the observed state before continuing.

The command verifies only this stand's containers. Separately pause operator
scripts and external clients that can write through the stores' published ports,
confirm that no application writer sessions remain in PostgreSQL, and maintain
that window through the snapshot. Then run:

```powershell
uv run python scripts/backup_db.py snapshot --confirm-source-quiesced
```

After the snapshot has reported success, resume the same owned Core stand with:

```powershell
uv run python -m scripts.live_stand up --stack core --ref HEAD --in-place --state-dir $stateDirectory
```

For a complete, verified in-place Core owner at the same source SHA, `up` keeps
the signed port map and reuses the verified owned volumes. It stops the selected
Core services, including the two data stores, before checking that their ports
are free and starting the stand. If another listener occupies a signed port at
the post-stop check, startup fails before the owner marker is rewritten. A port
claimed later can also fail the pre-build check, after the marker has been
rebound with the same map. Resolve the conflict and retry. Do not use `teardown`
to resume, since it removes owned data resources.

If a previous startup stopped after recording a current-schema resume
fingerprint, a retry keeps that marker's signed port map only when the source
SHA and resume schema still match. Those ports must already be free before
preparation; an incomplete marker does not authorize stopping containers.
Other incomplete or older ownership states retain their existing recovery
rules and may allocate different ports or refuse an upgrade. Port preservation
does not repair object URLs written against an earlier, different base URL.

The required flag is an operator attestation; the script cannot pause or prove
that external writers have stopped. It records the confirmation timestamp,
`operator_quiesced` consistency mode, and effective application storage public
base URL in the v3 manifest. The URL contains no credentials and binds
persisted object URLs to this snapshot; restore never accepts an
operator-supplied source URL. It also compares the database name and Alembic
revision before and after the dump. The application object source must be
configured with `STORAGE_BACKEND=s3` or `minio` and the
existing `StorageSettings` fields `STORAGE_S3_BUCKET`,
`STORAGE_S3_ENDPOINT_URL`, `STORAGE_S3_REGION`,
`STORAGE_S3_ACCESS_KEY_ID`, and `STORAGE_S3_SECRET_ACCESS_KEY`. Empty endpoint
uses the SDK's configured AWS endpoint; empty region defaults to `us-east-1`.
Credentials can come from the configured environment, application `.env` or
the AWS SDK credential provider chain. Never put credentials in arguments.

The standalone CLI reads these storage fields without initializing application
authentication settings. Process environment values override dotenv values.
`ENV_FILE_PATH` selects a specific file; an empty value or a nonexistent explicit
path disables dotenv loading. Without an override, the first existing project
root `.env` or `.env.local` is used, in that order. Authentication secrets are
not required merely to read the object-storage configuration.

The source object bucket and `BACKUP_S3_BUCKET` must differ. The snapshot
inventory includes every current object returned by paginated `ListObjectsV2`;
each read is pinned to the listed ETag and records a source VersionId when the
endpoint returns one. Endpoints must expose complete pagination markers and
object ETags. Unversioned sources are supported only while the operator keeps
the source quiesced; their bytes and ETag are recorded. Archived database and
object artifacts use run-scoped keys, conditional create-only writes, and
read-back size/SHA-256 checks. The paired manifest, which links the database
dump and every object copy, is written last as the commit marker. The current
limits are 100,000 source objects and a 64 MiB manifest; larger inventories
fail closed and are never truncated or published.

If a process stops before publishing the manifest, the run can leave
unreferenced immutable objects under its `snapshots/<snapshot-id>/` prefix.
The script does not delete them. A failure while publishing or reading back
the final manifest has an uncertain outcome: inspect that run's manifest and
artifacts before retrying. Use storage lifecycle policy or a separately
reviewed cleanup procedure; do not delete by broad prefix without proving run
ownership.

## Production Compose stack

`docker-compose.prod.yml` stores uploads in the bundled S3-compatible `minio`
service (SeaweedFS) with `STORAGE_BACKEND=minio`, bucket `uploads`, region
`us-east-1`, endpoint `https://minio:9000` (verified against the internal CA of the
TLS overlay, `docker-compose.prod-tls.yml`) and public base URL
`https://<PUBLIC_HOSTNAME>/api/v1/img` (or `STORAGE_S3_BASE_URL` when set). That is
the object source `snapshot` expects, so a paired snapshot of the production stack
covers every upload. The `static-data` volume is not used for uploads in
production, and a first production start needs no copy from it.

1. Quiesce the writers and keep the two stores running, with the same files and
   profiles as the deployment (a host that runs Temporal also passes `--profile temporal` here and in step 3, and adds `file-processor` to the `stop` service list):

   ```bash
   docker compose --profile prod -f docker-compose.yml -f docker-compose.go.yml -f docker-compose.prod.yml -f docker-compose.prod-tls.yml \
     stop caddy frontend gateway ws-hub backend outbox-worker notifications-worker
   ```

   Pause operator scripts and external clients as described above; the command does
   not prove that no other writer exists.
2. Run the CLI from a host that reaches both stores, for example with the loopback
   publications of `docker-compose.infra.yml` or through an SSH tunnel; `minio` publishes no host port in the production stack otherwise (`postgres`
   publishes `127.0.0.1:15432` when running `docker-compose.yml` + `docker-compose.prod.yml` without `docker-compose.infra.yml`, and `127.0.0.1:54321` when `docker-compose.infra.yml` is also layered via `ports: !override`). Supply, in the
   process environment, `DATABASE_URL` with the `ue_migrator` login (the value of
   `MIGRATION_DATABASE_URL_SOURCE_FILE`, host replaced by the reachable address),
   `STORAGE_BACKEND=minio`, `STORAGE_S3_BUCKET=uploads`,
   `STORAGE_S3_REGION=us-east-1`, `STORAGE_S3_ENDPOINT_URL` for the reachable `minio`
   address (the store serves HTTPS signed by the internal CA, so trust that CA with
   `AWS_CA_BUNDLE`), `STORAGE_S3_BASE_URL` exactly as the backend uses it, the key pair from
   `STORAGE_S3_ACCESS_KEY_ID_SOURCE_FILE` and `STORAGE_S3_SECRET_ACCESS_KEY_SOURCE_FILE`,
   and the `BACKUP_S3_*` destination, then run
   `uv run python scripts/backup_db.py snapshot --confirm-source-quiesced`.
3. Start the stack again with the same `up -d` command.

## Backup cadence

Owner decision (2026-12-17): the database is backed up every 12 hours, in Compose
and in Helm. The RPO target is 24 hours, and a daily backup cannot meet it: the
worst-case loss is the backup interval plus the age of the newest write the backup
preserved (see the [restore drill](restore-drill.md)).

- **Helm.** The CronJob renders `backup.schedule`, default `0 2,14 * * *`: 02:00
  and 14:00 in the cron time zone of the cluster's controller (the CronJob sets no
  `timeZone`). `concurrencyPolicy: Forbid` still prevents overlapping runs.
  `backup.successfulJobsHistoryLimit` and `backup.failedJobsHistoryLimit` stay 3.
  `ttlSecondsAfterFinished` (24 hours) deletes finished Jobs a day after they end,
  so only two or three finished Jobs are visible at a time and the history limits
  are never exceeded; long-term history lives in the collected Job logs and in the
  dump objects in the bucket. The chart never deletes uploaded dumps; how long they stay
  in the bucket is a storage lifecycle decision outside the chart.
- **Compose.** The production stack runs the `db-backup` and `backup-agent`
  services (owner decisions 2026-12-20 and 2026-12-22,
  [below](#compose-database-backup-sidecar)): at 02:00 and 14:00 Moscow time they
  back up the application, SpiceDB and Temporal databases and the uploaded files and
  keep the newest 14 rounds (7 days) on the server, with no operator action and an
  optional copy off the host. The paired `snapshot` of the production-stack steps
  above remains the only way to capture the database and the objects at one point,
  because it stops the application writers: run it before a release, a migration or
  a storage change. A non-quiesced snapshot mode that would allow it twice a day is
  still an open proposal in the restore drill runbook.

## Compose database backup sidecar

Owner decision (2026-12-20): the production Compose stack takes a backup every 12
hours and keeps 14 of them (7 days) on the server. Owner decision (2026-12-22): it
covers all three databases and the uploaded files, logs in with its own read-only
database login, exposes metrics and an alert rule, and can copy the backups to a
second place. The Helm CronJob keeps its own schedule; both run at 02:00 and 14:00.

| Service | What it backs up | Volume |
| --- | --- | --- |
| `db-backup` | the application, SpiceDB, Temporal and Temporal visibility databases | `db-backups` |
| `backup-agent` | the uploaded files in `minio` (bucket `uploads`), the optional off-host copy, the metrics | `file-backups` |

Both are defined in `docker-compose.prod.yml`. They need one new secret file, the
password of the backup login (`UE_BACKUP_DB_PASSWORD_SOURCE_FILE`; see the
[deployment guide](../DEPLOY.en.md)), and no new image or package. `DB_BACKUP_TIMES`,
`DB_BACKUP_TIMEZONE` and `DB_BACKUP_KEEP` are optional and have defaults.

In the commands below, `compose` stands for the production command:

```bash
FILES="-f docker-compose.yml -f docker-compose.go.yml -f docker-compose.prod.yml -f docker-compose.prod-tls.yml"
PROFILES="--profile prod"
compose() { docker compose $PROFILES $FILES "$@"; }
```

On a host that runs Temporal, set `PROFILES="--profile prod --profile temporal"`:
without the second profile `stop` and `up` pass over the Temporal services.

### What runs

- `db-backup-init` is a one-shot without a network. It hands `db-backups` to UID 999
  and `file-backups` to UID 10001, both with group 999 and mode 0750, and exits;
  every later `up` finds that done, changes nothing and exits 0. (Its only capability is
  `CHOWN`, which cannot change the mode of a directory another user owns, so it
  must not repeat the hand-over.)
- `db-backup` runs the same pinned `pgvector/pgvector:pg17` image as `postgres`, so
  `pg_dump` is the server's own major version, and starts once `postgres` is
  healthy and `postgres-roles-init` has finished. It runs as UID 999 with a
  read-only root filesystem, no capabilities and `no-new-privileges`, with limits of
  0.5 CPU and 256 MiB, on the internal `db_net` only, and publishes no port.
  [`infrastructure/postgres-backup/backup.sh`](../../infrastructure/postgres-backup/backup.sh)
  is its whole scheduler: a POSIX shell loop that sleeps until the next time in
  `DB_BACKUP_TIMES`, dumps and prunes. There is no cron daemon and nothing is
  installed when the container starts.
- `backup-agent` runs [`scripts/backup_agent.py`](../../scripts/backup_agent.py) in
  the backend image as UID 10001 with group 999, which lets it read the dumps and
  nothing else of PostgreSQL: it has no database login. Read-only root filesystem,
  no capabilities, limits of 0.5 CPU and 512 MiB, no published port. It joins
  `service_net` (to reach `minio`) and `public` (for the off-host copy and so that
  Prometheus can scrape it).

### The backup login

`db-backup` logs in as `ue_backup`, not as the bootstrap superuser.
`postgres-roles-init` creates and converges it on every start
([`bootstrap-backup-role.sql`](../../infrastructure/postgres-roles/bootstrap-backup-role.sql)):
`LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION BYPASSRLS`, a member of no
role, owner of nothing, read-only transactions by default. It may connect to the
four databases only and read their schemas, tables and sequences, including ones
created later; it has no `CREATE`, no `TEMPORARY` and no write privilege.
`BYPASSRLS` is what makes a dump hold every row. `pg_read_all_data` is not used,
because it can also read `pg_authid`, which holds the password verifiers of every
role. The same script takes `TEMPORARY` on these databases away from `PUBLIC`
(`ue_app` and `ue_worker` keep it on the application database). Its password comes
only from the secret file `ue_backup_db_password`, never from the environment of a
long-running service or an argument.

### What a dump is

`<database>-<UTC timestamp>Z.dump` is
`pg_dump --format=custom --no-owner --no-privileges` of one database: `university`
(the default of `POSTGRES_DB`), `spicedb`, `temporal` and `temporal_visibility`.
It is written under a temporary name, read back with `pg_restore --list`, given a
`.sha256` file in `sha256sum` format, and then renamed into place. A killed run
leaves no half-written dump behind, and the next start removes its temporary files.

A new dump is also compared with the last accepted one, by the number of rows it
holds. It is **refused** when it has no rows although there were some, or fewer than
half of at least 10: a database that was emptied or recreated must not rotate the
good dumps out. Temporal deletes finished workflow history all the time, so for
`temporal` and `temporal_visibility` the half rule applies only when the database was
recreated (another cluster or database identity). SpiceDB's transaction log
(`relation_tuple_transaction`) is not counted, because SpiceDB garbage collects it.
A large clean-up job can still trip the check: the old dumps stay, and you confirm it.
See [A refused backup](#a-refused-backup).

If `SPICEDB_ENDPOINT` points at a separately managed SpiceDB, its data is not in
these backups: the sidecar dumps the `spicedb` database of the bundled `postgres`
only. Back that service up with its own procedure.

### Uploaded files

After each new application dump (and otherwise half an hour after a slot)
`backup-agent` records the bucket: each distinct content once under
`blobs/<aa>/<sha256>`, and `manifests/files-<stamp>.json` with every key, its size,
SHA-256 and HTTP headers, and the names of the newest dumps at that time
(`database_dumps`). An object whose key, size and `ETag` did not change is not
downloaded again. It keeps the newest `DB_BACKUP_KEEP` manifests and the blobs
they name, so plan for one full copy of the uploads plus what changes in 7 days. A
bucket with more than 100 000 objects fails the backup, which raises the alert.

A snapshot is **refused** when every object of the last accepted one is gone from the
bucket, or more than half of them when it held at least 10; new uploads do not hide
what is gone. See [A refused backup](#a-refused-backup).

Every run also reads every stored blob and compares it with its name. A damaged blob
whose content the bucket still has is downloaded again. One that only an older
manifest names fails the run and is named in the log: copy it back from the off-host
copy (`fetch-offhost`), or delete the manifests that name it, which gives up those
snapshots. A damaged blob or dump is never uploaded, and never causes the deletion of
an off-host object.

### Schedule, retention and failures

| Variable | Default | Meaning |
| --- | --- | --- |
| `DB_BACKUP_TIMES` | `02:00 14:00` | Times of day to back up, `HH:MM`, separated by spaces, in `DB_BACKUP_TIMEZONE`. |
| `DB_BACKUP_TIMEZONE` | `Europe/Moscow` | Time zone name. Production runs on Moscow time, which has no daylight saving time, so the slots are 12 hours apart all year. |
| `DB_BACKUP_KEEP` | `14` | Number of newest dumps per database, and of files manifests, to keep: 14 is 7 days at two a day. |

Set them in the environment or the `.env` file that `docker compose` reads, then
run the usual `up -d` command; they are not secrets.

- A failed dump is retried up to 3 times, 5 minutes apart, and does not stop the
  dumps of the other databases. Every failure is an `ERROR:` line in
  `compose logs db-backup`. A slot is not given up: the loop waits (5 minutes, then
  10, 15 and so on, at most one hour), logs
  `no dump for the latest slot yet; trying again in N s` and tries the missing
  databases again.
- Old dumps of a database are deleted only after a new dump of it succeeded, so a
  database that cannot be dumped, or whose dump is refused, never erodes its
  history. Only files named like the sidecar's own dumps are pruned.
- One run at a time: a `once` beside the running service waits for it (`db-backup`,
  up to an hour) or is refused (`backup-agent`, exit 1).
- When a status file cannot be written (a full disk), the older result is removed,
  so the part reads as failed rather than as the last success.
- A success dated more than 5 minutes in the future (the clock was wrong and has
  been corrected) is not trusted: the container is `unhealthy` and a new backup is
  taken at once. See [A wrong clock](#a-wrong-clock) for the copies it left.
- A container turns `unhealthy` when the newest successful backup of any of its
  parts is older than the longest gap between slots plus one hour (13 hours by
  default). `compose ps` shows it.
- After a restart, a host reboot or an outage a backup that the latest slot still
  lacks is taken at once (files after half an hour at the latest).

```bash
compose ps db-backup backup-agent
compose logs --tail 20 db-backup backup-agent
compose exec db-backup ls -l /backups
compose exec backup-agent ls /file-backups/manifests
compose exec backup-agent python -m scripts.backup_agent healthcheck   # says what is stale
```

### A wrong clock

- A dump whose name is dated more than 5 minutes ahead of the clock is neither
  counted nor removed by retention, here or off-host, and the last successful dump
  is always kept. `db-backup` logs `dated ahead of the server clock`.
  Check the server clock first: if it is behind, this is a good dump.
  Only when `date -u` is right and a later backup is good does such a dump come
  from a clock that ran ahead; then remove it and its `.sha256` by hand.
- Files manifests carry a sequence number that only grows. The one taken last stays
  the newest whatever date its name carries, and it rotates like any other.

### A refused backup

`compose logs db-backup backup-agent` says what was refused and why. Nothing was
published or deleted, the result of the part is failed (alert `BackupFailed`), and
the backup is tried again until the data is back or the deletion is confirmed.

1. Find out why the data is gone. After a loss, stop `db-backup` and `backup-agent`
   and [restore](#restore-into-the-production-stack); the kept backups are the ones
   taken before it.
2. After a deliberate deletion (a purge, a reset, a new database) confirm it once:

   ```bash
   compose exec db-backup sh /backup-scripts/backup.sh accept university   # one or more databases
   compose exec backup-agent python -m scripts.backup_agent accept-files   # the uploaded files
   ```

   The next rounds compare with this new state. From then on the backups from before
   the deletion rotate out as usual, so copy any that you still need first.

The check only catches a collapse. A smaller loss, or one spread over several rounds
in steps below the limits, is backed up as a normal change and leaves only the last
`DB_BACKUP_KEEP` rounds to go back to.

### Metrics and alerts

`backup-agent` serves Prometheus metrics on port 9103 inside the Compose networks.
The label `part` is `app`, `spicedb`, `temporal`, `temporal_visibility`, `files`
or, once configured, `offhost`.

| Metric | Meaning |
| --- | --- |
| `ue_backup_last_success_timestamp_seconds` | When the newest successful backup completed; 0 before the first one. |
| `ue_backup_last_success_age_seconds` | Its age. Before the first success: the time since the agent first watched. |
| `ue_backup_last_result` | 1 when the latest attempt succeeded, 0 when it failed; absent before the first attempt. |
| `ue_backup_max_age_seconds` | The healthcheck limit: the longest gap between slots plus one hour. |

The Prometheus of this repository scrapes it (job `backup-agent`) and evaluates
[`alerts/backup.yaml`](../../infrastructure/observability/alerts/backup.yaml):
`BackupStale` when a part is older than the limit, `BackupFailed` when the latest
attempt of a part has been failed for 15 minutes, and `BackupMetricsMissing` when the
metrics disappear for 30 minutes. The last one stays until the metrics are back, also
after you remove the backup services on purpose; then remove the rule file or the
Prometheus data. A stack that never ran them is not alerted.

**The production command above does not start Prometheus.** Add
`-f docker-compose.observability.yml` to it (the overlay needs
`METRICS_BASIC_AUTH_PASSWORD` and `GRAFANA_ADMIN_PASSWORD`), or nothing evaluates the rules. A firing alert is
visible in Prometheus (`http://127.0.0.1:9090/alerts`) and Grafana; it reaches a
person by e-mail only with the overlay below.

### E-mail alerts

Add [`docker-compose.backup-alerts.yml`](../../docker-compose.backup-alerts.yml)
after the observability file and set:

| Variable | Meaning |
| --- | --- |
| `BACKUP_ALERT_EMAIL` | Recipient; several are separated by `;` or `,`, without spaces. Empty, the default, sends nothing. |
| `BACKUP_ALERT_REPEAT_INTERVAL` | How often a problem that lasts is mailed again: a duration such as `30m`, `12h` or `1d`. Default `12h`; Grafana does not start with any other form. |

The mail leaves through the mail server of the application: `SMTP_HOST`,
`SMTP_PORT`, `SMTP_SECURITY`, `SMTP_USER`, `MAIL_FROM` and the secret file
`smtp_password`. Grafana reads that file itself, so the password is in no
environment variable, rendered configuration or log. Grafana runs as UID 472 and
must be able to read the source file, for example
`setfacl -m u:472:r "$SMTP_PASSWORD_SOURCE_FILE"`. `starttls` requires STARTTLS;
`ssl` works only on port 465. When a setting cannot work, Grafana does not start
and logs a `backup alerts:` line. After a change run the same `up -d` command.

**Send a test mail** after installation: in Grafana (`http://127.0.0.1:3000`) open
Alerting, Notification configuration, Contact points; on `backup-alert-mail` choose
View, then Test, Send test notification. The dialog says whether the mail server
accepted it.

One mail covers one incident, whichever parts it touches. It is sent when
Prometheus has a firing backup alert (stale, failed, metrics gone), has had no
`backup-agent` metrics for 30 minutes (never started, or gone) or cannot be
queried. It is repeated after `BACKUP_ALERT_REPEAT_INTERVAL`, and one `RESOLVED`
mail follows about 45 minutes after the last alert ends. A part that fails while
the incident is open sends no mail of its own: Grafana and Prometheus show which
parts are affected, the logs of `db-backup` and `backup-agent` why. While the mail
server is down or refuses the address, the alert stays firing in Grafana
(Alerting), Grafana logs `Notify for alerts failed` and tries again every five
minutes.

To switch the mail off, empty `BACKUP_ALERT_EMAIL` and run `up -d` with the
overlay still listed: that removes the rule and the contact point, which would
otherwise stay in the Grafana volume.

### Off-host copy

The volumes live on the same host as the data. `docker compose down -v`, a lost disk
or a lost host removes the backups together with the originals. `backup-agent` can
copy them to an S3-compatible store elsewhere. This is **off** until the operator
adds the overlay
[`docker-compose.backup-offhost.yml`](../../docker-compose.backup-offhost.yml) to
the production command and sets:

| Variable | Meaning |
| --- | --- |
| `BACKUP_OFFHOST_ENDPOINT_URL` | `https` URL of the store; plain HTTP is refused. |
| `BACKUP_OFFHOST_BUCKET` | An existing private bucket. |
| `BACKUP_OFFHOST_ACCESS_KEY_ID_SOURCE_FILE`, `BACKUP_OFFHOST_SECRET_ACCESS_KEY_SOURCE_FILE` | Secret files with a key limited to that bucket, readable by UID 10001. |
| `BACKUP_OFFHOST_PREFIX`, `BACKUP_OFFHOST_REGION` | Optional; `university-backup`, `us-east-1`. |
| `BACKUP_OFFHOST_KEEP` | Newest dumps per database and files manifests kept in the store; default `DB_BACKUP_KEEP`. `0` deletes nothing. |
| `BACKUP_OFFHOST_CA_FILE` | Optional: path inside the container of a mounted CA certificate for a private store. |

After each backup it uploads the new dumps with their checksum files, the new file
blobs and then the manifest, only creating objects (`If-None-Match: *`, which the
store must support) and reading each one back to compare its SHA-256. A failure sets
`ue_backup_last_result{part="offhost"}` to 0, turns the container `unhealthy` once
the copy is older than the limit, and raises `BackupStale`.

The copy holds every row and every upload, personal data included: choose a store
you may keep that data in, keep the bucket private and encrypted at rest. The key
on the server can delete what it wrote (that is how retention works). To survive a
compromised server, enable versioning or Object Lock on the bucket, or set
`BACKUP_OFFHOST_KEEP=0` with a key that cannot delete and let a lifecycle rule
expire old objects.

Retention deletes only objects that this installation uploaded or read back itself
(recorded in `file-backups`), so a rebuilt server does not push out the backups of
the one it replaces. Remove those by hand once you no longer need them.

### Change the retention

Set `DB_BACKUP_KEEP`, for example `28` for 14 days, and run
`compose up -d db-backup backup-agent`. Raising it keeps more from the next backup
on. Lowering it removes the surplus after the next successful backup. Plan the disk
for `DB_BACKUP_KEEP` dumps of each database plus the one being written, and for the
file blobs.

### Copy the dumps off the host

Without the off-host copy above, copy the newest backup to another machine on a
schedule you control:

```bash
compose cp db-backup:/backups ./university-backup/databases
compose cp backup-agent:/file-backups ./university-backup/files
(cd university-backup/databases && sha256sum -c ./*-<stamp>.dump.sha256)
```

A backup holds every row of the databases, personal data included, so move and store
it the way the database itself is protected: encrypted in transit and at rest, with
access limited to the operators who can already read the database. The backups hold
no secret files: keep the secrets (database passwords, encryption key rings,
certificates) somewhere safe of their own, or the restored data cannot be read.

### Prove that a dump restores

The [restore drill](restore-drill.md) restores an application dump into a disposable
PostgreSQL container, never into the production stack. Keep the `.sha256` file
beside the dump:

```bash
uv run python -m scripts.restore_drill restore-dump --dump ./university-<stamp>.dump
```

It checks the file against its checksum, restores it with the options of
`scripts/backup_db.py restore` (as the migration role `ue_migrator`, so the restored
objects are owned by it, as in production), applies
`infrastructure/postgres-roles/bootstrap-app-roles.sql` and
`bootstrap-narrow-grants.sql`, checks that the Alembic revision belongs to this
repository and that tables and rows came back, starts the backend under
`ENVIRONMENT=testing` with local in-memory settings as `ue_app` until
`GET /health/ready` answers 200, checks row-level security (roles and grants
are enforced inside PostgreSQL by the bootstrap scripts), and measures the time
to that working backend against the 30-minute RTO target. It cannot measure RPO:
what a failure loses is the age of the newest backup at that moment, up to 12 hours
while backups succeed. A local run on 2026-12-20 restored a dump with 1234 rows in
about 17 seconds (before role bootstrap, backend startup and row-level security
checks were added); that is a sample, not a measurement of production data. The
command does not check SpiceDB or Temporal dumps, which have no Alembic revision.

### Restore into the production stack

Restore in this order. It works on an empty server and on a damaged one, and it
drops nothing: each database is restored beside the live one and then takes its
name.

1. **Collect the backup.** Pick one round: the four dumps with the newest common
   date, and copy them to `./restore`. If dates lie ahead of the server clock,
   check the clock before you pass them over ([a wrong clock](#a-wrong-clock)).
   On the same server:

   ```bash
   mkdir -p restore
   compose cp db-backup:/backups/university-<stamp>.dump restore/    # and the other three
   ```

   On a new server, fetch the off-host copy (the overlay must be in `FILES`, and
   the folder must be writable by UID 10001). The fetched files are a full copy of
   the data that every local account can read, so work inside a directory that only
   you can open:

   ```bash
   mkdir -p restore && sudo chown 10001:999 restore
   compose run --rm -v "$PWD/restore:/restore" backup-agent \
     python -m scripts.backup_agent fetch-offhost --destination /restore
   ```

2. **Stop everything that writes, then start only the stores.** `up` creates the
   databases, roles and the empty bucket on a new server; neither SpiceDB nor the
   application starts. A Temporal server left running holds its two databases and
   step 5 cannot rename them: check `PROFILES` above.

   ```bash
   compose stop
   compose up -d postgres postgres-roles-init minio-init
   compose wait postgres-roles-init   # the roles must exist before a restore
   ```

3. **Uploaded files.** `restore-files` verifies every blob first and refuses a
   bucket that holds objects; if the object store survived, skip this step. To
   replace a damaged store, keep a copy of its volume for investigation first.

   ```bash
   # from the file-backups volume of this server
   compose run --rm backup-agent python -m scripts.backup_agent restore-files
   # on a new server, from the fetched off-host copy
   compose run --rm -v "$PWD/restore:/restore:ro" backup-agent \
     python -m scripts.backup_agent restore-files --source /restore/files
   ```

   The manifest taken last is used, whatever date its name carries; the command
   logs which one and why. If a damaged manifest is or may be the last one,
   nothing is restored: choose one yourself with `--manifest`. When you restore an
   older application dump, pass `--manifest files-<stamp>.json` of the oldest
   manifest whose `database_dumps` names that dump.

4. **Databases: application, SpiceDB, then Temporal.** `university` is the default
   of `POSTGRES_USER` and `POSTGRES_DB`; use your values. Each new database gets
   the owner of the live one, and `--role` makes the restored objects belong to the
   service that uses them: for the application that is `--role=ue_migrator`, which
   owns the live schema.

   ```bash
   mark() {  # database, the mark or NULL
     compose exec -T postgres psql -U university -d postgres -v ON_ERROR_STOP=1 \
       -c "COMMENT ON DATABASE ${1}_restored IS $2" < /dev/null
   }
   restore() {  # database, its owner, owner of the restored objects, dump file
     # Clear any previous restore status before a fresh try so a failed retry
     # never looks green.
     mark "$1" NULL 2> /dev/null || :
     compose exec -T postgres createdb -U university -O "$2" "${1}_restored" < /dev/null &&
     compose exec -T postgres pg_restore -U university --no-owner --no-privileges \
       --exit-on-error --role="$3" --dbname "${1}_restored" < "$4" &&
     mark "$1" "'restore complete'"
   }
   D=restore             # on a new server: D=restore/databases
   restore university university ue_migrator $D/university-<stamp>.dump
   restore spicedb ue_spicedb ue_spicedb $D/spicedb-<stamp>.dump
   restore temporal ue_temporal ue_temporal $D/temporal-<stamp>.dump
   restore temporal_visibility ue_temporal ue_temporal $D/temporal_visibility-<stamp>.dump
   ```

   If a previous run failed after `createdb` created `<database>_restored`, retrying
   step 4 fails with `ERROR: database "<database>_restored" already exists` because
   this procedure drops nothing automatically. Inspect the incomplete scratch
   database first, then manually drop it (`DROP DATABASE "<database>_restored";`) or
   rename it (`ALTER DATABASE "<database>_restored" RENAME TO ...;`) before running
   `restore` again.

   On the same server compare `SELECT count(*)` of a few large tables and
   `alembic_version` before swapping.

5. **Swap the names.** All eight renames run in one transaction: either all four
   databases are swapped, or nothing is renamed and you can run the step again.

   ```bash
   ready=$(compose exec -T postgres psql -U university -d postgres -XAtq \
     -v ON_ERROR_STOP=1 -c "SELECT count(*) FROM pg_database
       WHERE datname IN ('university_restored', 'spicedb_restored',
           'temporal_restored', 'temporal_visibility_restored')
         AND shobj_description(oid, 'pg_database') = 'restore complete'" < /dev/null)
   if [ "$ready" = 4 ]; then
     compose exec -T postgres psql -U university -d postgres -v ON_ERROR_STOP=1 \
       --single-transaction -f - <<'SQL'
   ALTER DATABASE university RENAME TO university_before_restore;
   ALTER DATABASE university_restored RENAME TO university;
   ALTER DATABASE spicedb RENAME TO spicedb_before_restore;
   ALTER DATABASE spicedb_restored RENAME TO spicedb;
   ALTER DATABASE temporal RENAME TO temporal_before_restore;
   ALTER DATABASE temporal_restored RENAME TO temporal;
   ALTER DATABASE temporal_visibility RENAME TO temporal_visibility_before_restore;
   ALTER DATABASE temporal_visibility_restored RENAME TO temporal_visibility;
   SQL
   else
     echo "nothing renamed: $ready of 4 restored databases are complete" >&2
   fi
   ```

   A rename fails while a session is connected to that database (`compose stop` the
   service that holds it) or while a `*_before_restore` database of an earlier
   restore still exists (drop or rename it); then run the step again. After a
   successful swap, running it again renames nothing and reports `0 of 4`.

6. **Repair SpiceDB.** SpiceDB derives its revisions from PostgreSQL transaction
   ids, which a dump carries over but the server it is restored on does not. Run
   the repair before SpiceDB starts:

   ```bash
   compose run --rm --no-deps spicedb datastore repair --datastore-engine postgres \
     --datastore-conn-uri "postgres://ue_spicedb@postgres:5432/spicedb?sslmode=disable" \
     --skip-release-check=true transaction-ids
   ```

7. **Start the stack** with `compose up -d`. `postgres-roles-init` converges owners
   and grants (the backup login included), `migrations` upgrades the application
   schema when the dump is older than the code, and the Temporal schema job upgrades
   its own.

8. **Verify** before opening the site: sign in, check that a person still has the
   access they should have (for example, an event organiser can edit their event),
   and open an uploaded file. If something is wrong, stop `db-backup` and
   `backup-agent` first: their new backups push the oldest good ones out after 14
   rounds. A restored state much smaller than the one before is refused until you
   confirm it ([A refused backup](#a-refused-backup)). When everything is right, drop the `*_before_restore` databases by hand
   and delete `./restore` (with `sudo` after a fetch); the next backup round covers
   the restored data.

The new-server path (steps 1 to 7) was rehearsed on 2026-12-22 on Docker Desktop:
the off-host copy of one disposable Compose project was restored into a second,
empty one. The row counts of all four databases matched, SpiceDB answered the
permission checks and accepted a new relationship, and two uploaded files came back
with the same checksums and headers. The repair of step 6 ran but had nothing to
move, because the new server was already past the old transaction ids. A second run
of steps 2, 4, 5 and 7 on the application database showed that the restore drops
every grant and the `up` of step 7 brings them back. The data were a small sample,
and neither the application nor the Temporal server was started. The whole sequence
has not been rehearsed on the production stack: rehearse it on a copy before relying
on it.

### What can be inconsistent

The databases and the files are not saved in one transaction. A round runs in this
order: application, SpiceDB, Temporal, Temporal visibility, files, off-host copy,
minutes apart. After a restore:

- **Permissions.** SpiceDB is the same age as the application database or a little
  newer. It can name objects the application no longer has (harmless: ids are not
  reused) and can already reflect a permission change that the restored
  application does not show. If the dumps come from different rounds (one failed),
  an older SpiceDB lacks newer grants: run
  `compose run --rm -v "$PWD/scripts:/app/scripts:ro" backend python -m scripts.backfill_event_relationships` and
  `... backfill_group_participants`, which add missing relationships and do not
  remove stale ones.
- **Temporal.** A workflow can refer to rows that the restored application does not
  have, and activities that had finished after the dump can run again (for example
  a message is sent twice).
- **Files.** The bucket is read after the application dump: it can hold uploads the
  database does not know, and a file deleted in between is missing, which shows as
  a broken link.
- **Not backed up:** Valkey (cache, rate limits, the revocation list), NATS
  JetStream and the secret files. A session or token revoked shortly before the
  failure can be accepted again until it expires; rotate the signing keys when that
  matters. Events still in the application's outbox table are published again.

## Restore a paired snapshot into isolated targets

Choose an object bucket distinct from both the source object bucket and
`BACKUP_S3_BUCKET`. It must also match the application bucket configured for
this restore process. Supply the target `STORAGE_S3_*` values through the
process environment; do not edit `.env` for a restore. If `STORAGE_S3_BASE_URL`
is set, pass that exact URL as the target public base. Otherwise the effective
base is the configured endpoint plus bucket, or the standard AWS bucket URL.
The restore target is a required bucket and prefix pair;
the prefix may be empty when restoring keys at the bucket root. The selected
prefix must have no current objects, versions, delete markers, or incomplete
multipart uploads. Configure
`BACKUP_RESTORE_ADMIN_DATABASE_URL` to a PostgreSQL administrative database,
choose a nonexistent database named `restore_<name>`, and replace the example
manifest key with the exact key printed by `snapshot`:

```powershell
uv run python scripts/backup_db.py restore-snapshot --manifest-key 'database/snapshots/<snapshot-id>/database.manifest.json' --target-database restore_university_demo --objects-target-bucket university-restore-20261001 --objects-target-prefix restore-20261001 --objects-target-public-base-url https://cdn.restore.example.edu/uploads
```

Keep `BACKUP_RESTORE_ADMIN_DATABASE_URL` and storage credentials in the process
environment or configured secret provider; never place connection URLs or
credentials in command arguments. `--objects-target-public-base-url` must
exactly match the effective target application storage base URL. It may be an
absolute HTTPS URL (or explicitly opted-in local HTTP endpoint) or a normalized
origin-relative path such as `/api/v1/img`. For a root-relative base, use one
leading slash and no authority, scheme, query, fragment, percent escape,
backslash, semicolon, doubled slash, or dot segment; a trailing slash is
normalized away. The target bucket argument must exactly match
`STORAGE_S3_BUCKET`.

A root-relative base is only a URL setting; it does not create or configure a
public route. The source snapshot's configured route must have served the
source bucket URLs, and the isolated target deployment must route the exact
configured target base to the target bucket and restored keys before it is
connected to the application. When using `/api/v1/img`, the restored object
keys must continue to satisfy the application's existing public image-category
and private-file authorization rules. Verify this routing in the deployment
environment; this CLI validates the URL binding and S3 object bytes, not the
HTTP route.

The current `attachments.url` database constraint requires an absolute HTTP(S)
URL. A root-relative target base cannot restore chat attachment references under
that constraint; use an absolute target base for snapshots containing those
references. The object inventory does not identify which objects are referenced
by attachment rows, so it cannot prove this compatibility before database restore.
A transactional reference-update failure leaves the source unchanged and the
isolated target available for investigation. The deployed chat-restore acceptance
must use an absolute base and verify authorized downloads from restored DB URLs.

Before writes, restore validates the v3 manifest, downloads and verifies the
database dump and every unique object copy, checks that the database target
does not exist, and checks that the selected target prefix has no current
objects, versions, delete markers, or incomplete multipart uploads. To restore
at the bucket root, pass `--objects-target-prefix=` as one argument so shells
that drop standalone empty native arguments still pass the empty prefix. The target
S3 endpoint must support `ListObjectVersions`, `ListMultipartUploads`, pinned
`GetObject` reads, and `If-None-Match: *` for `PutObject` and
`CompleteMultipartUpload`. Unsupported or incomplete preflight/conditional
operations fail closed. Conditional creates prevent a concurrent writer from
replacing an object. Object bytes are restored under
`<target-prefix>/<original-key>`, and listed HTTP metadata is preserved. In the
isolated restored database, the command checks the exact Alembic revision and
the current schema's allowlisted storage reference columns before updating any
rows. It maps exact source-base/source-key pairs in `user_profiles.avatar_url`,
`stories.cover_url`, `events.image_url`,
`event_files.file_url`, `news.image_url`, `news_media_assets.storage_url`, and
`attachments.url` (plus legacy dropped `user_profiles.cover_url` in pre-drop
snapshots) to the same
target bucket keys and target public base. External URLs remain unchanged. A
source-base reference missing from the manifest, incompatible schema, or
target URL exceeding a finite database column limit fails closed. Unprocessed
`stored_events` and unresolved `failed_outbox_events` containing source storage
URLs also fail closed. Their nested JSON string values are decoded before the
source-prefix check, so escaped Unicode and slash forms cannot hide a retryable
source URL; the prefix is supplied as a bound SQL value. Signed event/audit
records are never rewritten. The database reference update commits before
object uploads begin. If that
transaction fails, the command reports an incomplete restore and writes no
target objects.

The restore is isolated, not a distributed transaction. PostgreSQL and S3 do
not share an atomic commit. If the command stops after the database restore or
some object writes, it leaves the newly created database and any target
objects untouched for inspection; it never removes source data or performs
best-effort cleanup. Keep the target database and object prefix disconnected
from the application until the command succeeds and an operator validates the
result. After a partial restore, inspect the isolated targets and use a new
database name and empty object prefix for another attempt. The script never
overwrites a database or object.

## Scope and limits

The original `backup` and `restore` commands remain schema-v1 database-only
operations for compatibility. Use `snapshot` and `restore-snapshot` when a
coordinated database/object recovery point is required. The reader still
parses v2 paired manifests, but v2 does not bind the source public storage URL.
The source bucket name is not enough to derive that URL safely: deployments
may use a custom endpoint, path, or public CDN base. The CLI therefore refuses
v2 paired restore before creating the target database or writing target
objects; it will not guess a source base or accept an unverified replacement.
This compatibility limit does not delete or invalidate existing v2 artifacts.
Retain them with their database and object payloads. To recover a v2 snapshot,
first establish the exact source storage base and bucket from trustworthy
configuration captured for that snapshot, then restore the original database
and storage topology in an isolated environment using a separately validated
procedure. This CLI has no v2 topology-migration workflow; do not use it to
move v2 references to a different bucket or prefix. Create a fresh v3 snapshot
for automated restore into a separate target bucket and prefix. The v3
manifest's revision is the Alembic database revision, not the application
source commit.
Quiescence is attested by the operator and cannot be independently established
by the CLI.

The Helm CronJob still has its separate direct pg_dump/rclone implementation
and is not yet wired to this manifest/restore CLI. The Compose services write
their own format (plain dump files with checksum files, and file manifests of the
agent); restore them with the steps of the
[Compose section](#restore-into-the-production-stack). Mocked S3 integration checks
and a local ephemeral PostgreSQL schema/remap/rollback proof have run. During a
paired database/S3 restore on the local Core Compose stand on 2026-11-30 at
`371a44162bc2e06e4bf367259975cd9e163ad2bf`, the source database and bucket remained
unchanged. The operator attested source quiescence. See [MVP status](../superpowers/plans/STATUS.md).
Certification of RPO ≤24 hours (with backups every 12 hours, owner decision 2026-12-17)
and RTO ≤30 minutes requires an isolated end-to-end restore, freshness monitoring,
concurrent-write controls, and measured recovery evidence.
The [restore drill](restore-drill.md) repeats the isolated restore under a concurrent
writer and measures both numbers; it does not provide freshness monitoring.
