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
   profile as the deployment:

   ```bash
   docker compose --profile prod -f docker-compose.yml -f docker-compose.go.yml -f docker-compose.prod.yml -f docker-compose.prod-tls.yml \
     stop caddy frontend gateway ws-hub file-processor backend outbox-worker notifications-worker
   ```

   Pause operator scripts and external clients as described above; the command does
   not prove that no other writer exists.
2. Run the CLI from a host that reaches both stores, for example with the loopback
   publications of `docker-compose.infra.yml` or through an SSH tunnel; `minio` and
   `postgres` publish no host port in the production stack otherwise. Supply, in the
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
- **Compose.** The production stack runs the `db-backup` service (owner decision
  2026-12-20, [below](#compose-database-backup-sidecar)): a `pg_dump` sidecar that
  dumps the application database at 02:00 and 14:00 Moscow time and keeps the
  newest 14 dumps (7 days) on the `db-backups` volume, with no operator action. It
  covers the database only. Uploaded files live in object storage and have no
  scheduled copy in Compose; the paired `snapshot` of the production-stack steps
  above is the only procedure that captures both stores, and it stops the
  application writers, so an operator runs it when an object recovery point is
  wanted (before a release, a migration or a storage change). A non-quiesced
  snapshot mode that would allow it twice a day is still an open proposal in the
  restore drill runbook.

## Compose database backup sidecar

Owner decision (2026-12-20): the production Compose stack takes a database backup
every 12 hours with a `pg_dump` sidecar and keeps 14 of them (7 days) locally. The
Helm CronJob keeps its own schedule; both run at 02:00 and 14:00. The sidecar is
defined in `docker-compose.prod.yml` and needs no new secret or package. It adds
three optional variables, `DB_BACKUP_TIMES`, `DB_BACKUP_TIMEZONE` and
`DB_BACKUP_KEEP`, which all have defaults (see below).

### What runs

- `db-backup-init` is a one-shot without a network. When the `db-backups` volume is
  not yet owned by UID 999 with mode 0700 it hands it over, and exits; every later
  `up` finds that done, changes nothing and exits 0. (Its only capability is
  `CHOWN`, which cannot change the mode of a directory another user owns, so it
  must not repeat the hand-over.)
- `db-backup` runs the same pinned `pgvector/pgvector:pg17` image as `postgres`, so
  `pg_dump` is the server's own major version, and starts once `postgres` is
  healthy. It runs as UID 999 with a read-only root filesystem, no capabilities and
  `no-new-privileges`, with limits of 0.5 CPU and 256 MiB. It sits on the internal
  `db_net` only and publishes no port.
- [`infrastructure/postgres-backup/backup.sh`](../../infrastructure/postgres-backup/backup.sh)
  is the whole scheduler: a POSIX shell loop that sleeps until the next time in
  `DB_BACKUP_TIMES`, dumps and prunes. There is no cron daemon and nothing is
  installed when the container starts.
- The login is the bootstrap login of `postgres`, because `pg_dump` has to read
  every row past row-level security. Its password comes only from the existing
  `postgres_password` secret file, never from the environment or an argument. The
  service is the only long-running one that holds that file, and
  `tests/test_compose_runtime_credential_isolation.py` names it as such. A
  dedicated read-only backup login would need a role-bootstrap change and a new
  secret and is not part of this decision.

### What a dump is

The file `university-<UTC timestamp>Z.dump` is
`pg_dump --format=custom --no-owner --no-privileges` of the application database
(`POSTGRES_DB`): the same options as `scripts/backup_db.py` and the Helm CronJob.
It is written under a temporary name, read back with `pg_restore --list`, given a
`university-<stamp>.dump.sha256` file in `sha256sum` format, and then renamed into
place. A killed run leaves no half-written dump behind, and the next start removes
its temporary files. The databases of SpiceDB and Temporal are not included, and
neither are uploaded files.

### Schedule, retention and failures

| Variable | Default | Meaning |
| --- | --- | --- |
| `DB_BACKUP_TIMES` | `02:00 14:00` | Times of day to back up, `HH:MM`, separated by spaces, in `DB_BACKUP_TIMEZONE`. |
| `DB_BACKUP_TIMEZONE` | `Europe/Moscow` | Time zone name. Production runs on Moscow time, which has no daylight saving time, so the slots are 12 hours apart all year. |
| `DB_BACKUP_KEEP` | `14` | Number of newest dumps to keep: 14 is 7 days at two dumps a day. |

Set them in the environment or the `.env` file that `docker compose` reads, then
run the usual `up -d` command; they are not secrets.

- A failed dump is retried up to 3 times, 5 minutes apart. Every failure is an
  `ERROR:` line in `docker compose logs db-backup`. When all attempts fail, the
  slot is not given up: the loop waits (5 minutes, then 10, 15 and so on, at most
  one hour), logs `no dump for the latest slot yet; trying again in N s` and tries
  again, until one dump succeeds. It never exits, so the container is not
  restarted into a tight loop.
- Old dumps are deleted only after a new dump succeeded, so a database that cannot
  be dumped never erodes the history. Only files named like the sidecar's own dumps
  are pruned; anything else an operator puts on the volume stays.
- The container turns `unhealthy` when the newest successful dump is older than the
  longest gap between slots plus one hour (13 hours by default).
  `docker compose ps` shows it. Compose raises no alert on its own, so someone has
  to look at the status or the log.
- After a restart, a host reboot or an outage the service takes a dump at once when
  the newest dump is older than the most recent scheduled slot.

Check it with the production command's file list, here as `$FILES`:

```bash
FILES="-f docker-compose.yml -f docker-compose.go.yml -f docker-compose.prod.yml -f docker-compose.prod-tls.yml"
docker compose --profile prod $FILES ps db-backup
docker compose --profile prod $FILES logs --tail 20 db-backup
docker compose --profile prod $FILES exec db-backup ls -l /backups
```

### Change the retention

Set `DB_BACKUP_KEEP`, for example `28` for 14 days, and run
`docker compose --profile prod $FILES up -d db-backup`. Raising it keeps more from
the next dump on. Lowering it removes the surplus after the next successful dump.
Plan the disk: the volume holds `DB_BACKUP_KEEP` dumps plus the one being written.

### Copy the dumps off the host

The `db-backups` volume lives on the same host as the database. `docker compose
down -v`, a lost disk or a lost host removes the dumps with the data, so copy at
least the newest dump to another machine on a schedule you control. The sidecar
does not do it.

```bash
docker compose --profile prod $FILES cp db-backup:/backups/university-<stamp>.dump .
docker compose --profile prod $FILES cp db-backup:/backups/university-<stamp>.dump.sha256 .
sha256sum -c university-<stamp>.dump.sha256
```

A dump holds every row of the database, personal data included, so move and store
it the way the database itself is protected: encrypted in transit and at rest, with
access limited to the operators who can already read the database.

### Prove that a dump restores

The [restore drill](restore-drill.md) restores one of these dumps into a disposable
PostgreSQL container, never into the production stack. Keep the `.sha256` file
beside the dump:

```bash
uv run python -m scripts.restore_drill restore-dump --dump ./university-<stamp>.dump
```

It checks the file against its checksum, restores it with the options of
`scripts/backup_db.py restore` (as the migration role `ue_migrator`, so the restored
objects are owned by it, as in production), checks that the Alembic revision
belongs to this repository and that tables and rows came back, and measures the
time to a usable database against the 30-minute RTO target. It cannot measure RPO:
what a failure loses is the age of the newest dump at that moment, up to 12 hours
while backups succeed. A local run on 2026-12-20 restored a dump with 1234 rows in
about 17 seconds; that is a sample, not a measurement of production data.

### Restore into the production stack

Restore into a new database beside the live one, check it, then swap the names.
Nothing is dropped.

1. Verify the dump on the volume:
   `docker compose --profile prod $FILES exec db-backup sh -c 'cd /backups && sha256sum -c university-<stamp>.dump.sha256'`.
2. Stop every service that writes, with the list of the paired-snapshot steps above
   and `pgbouncer`, so that no session stays on the database.
3. Create the target and stream the dump into it. `university` is the default of
   `POSTGRES_USER`; use your value:

   ```bash
   docker compose --profile prod $FILES exec -T postgres createdb -U university university_restored
   docker compose --profile prod $FILES exec -T db-backup cat /backups/university-<stamp>.dump \
     | docker compose --profile prod $FILES exec -T postgres pg_restore -U university \
         --no-owner --no-privileges --exit-on-error --role=ue_migrator \
         --dbname university_restored
   ```

   `--role=ue_migrator` makes the migration role (it exists once
   `postgres-roles-init` has run) own the restored objects, as it owns the live
   schema, instead of the bootstrap login.

4. Compare `SELECT count(*)` of a few large tables and `alembic_version` in
   `university` and `university_restored`.
5. Swap the names; this fails, harmlessly, while any session is still connected:

   ```bash
   docker compose --profile prod $FILES exec -T postgres psql -U university -d postgres -v ON_ERROR_STOP=1 \
     -c "ALTER DATABASE university RENAME TO university_before_restore" \
     -c "ALTER DATABASE university_restored RENAME TO university"
   ```

6. Start the stack with the usual `up -d`. `postgres-roles-init` converges the role
   grants on every start (the restore keeps no owners or grants), and `migrations`
   upgrades the schema when the dump is older than the code.
7. After the stack is verified, drop `university_before_restore` by hand. The
   sidecar's next dump already covers the restored database.

Steps 3 and 5 were run against a disposable `postgres` service with a sample table
on 2026-12-20, and the drill restores real dumps in isolation. The whole sequence,
including the application start in step 6, has not been rehearsed on the production
stack: rehearse it on a copy before relying on it.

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
`user_profiles.cover_url`, `stories.cover_url`, `events.image_url`,
`event_files.file_url`, `news.image_url`, and `attachments.url` to the same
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
and is not yet wired to this manifest/restore CLI. The Compose sidecar likewise
writes plain dump files with checksum files, not manifests; `restore_drill
restore-dump` is the tested way to restore them. Mocked S3 integration checks
and a local ephemeral PostgreSQL schema/remap/rollback proof have run. During a
paired database/S3 restore on the local Core Compose stand on 2026-11-30 at
`371a44162bc2e06e4bf367259975cd9e163ad2bf`, the source database and bucket remained
unchanged. The operator attested source quiescence. See [MVP status](../superpowers/plans/STATUS.md).
Certification of RPO ≤24 hours (with backups every 12 hours, owner decision 2026-12-17)
and RTO ≤30 minutes requires an isolated end-to-end restore, freshness monitoring,
concurrent-write controls, and measured recovery evidence.
The [restore drill](restore-drill.md) repeats the isolated restore under a concurrent
writer and measures both numbers; it does not provide freshness monitoring.
