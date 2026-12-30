# Event image retention under tenant RLS

Event image cleanup first validates the configured storage backend and the
canonical event-owned key. Ownership alone does not prove that deleting the
object is safe: legacy events can share an image URL.

The current HTTP create endpoint refuses supplied image URLs. Updates accept
only the current URL or an image owned by that event. The retention rule protects
existing legacy references; it does not imply that the current API permits
cross-event image reuse.

## Fail-closed deletion boundary

On PostgreSQL, reference-aware cleanup proceeds only when
`pg_catalog.row_security_active` is explicitly false, for the current database
session, for every table that could name an image. The unqualified relation names
match the ORM lookup. It then searches the same columns as the reclaim command
below, so an image that a news item, a message or any other row mentions stays.
A tenant-filtered empty result is not evidence that an object is globally
unreferenced. Unknown database dialects and failed visibility checks retain the
object. SQLite keeps its existing unfiltered reference lookup.

The application does not acquire a privileged role, disable RLS, or change
policies. A normal role subject to FORCE RLS therefore retains **all** replaced
or deleted event images, including genuine orphans. The database event update
or deletion still completes. Canonical ownership and reference checks remain
mandatory when the current session already has complete visibility. The one
deletion that does not wait for complete visibility is that of a draft which was
never published (below).

## Daily cleanup of abandoned uploads

The daily search for unused uploads under `tmp/event_images/` follows the same
boundary. Before it deletes anything it requires `row_security_active` to be false for every table it
searches and at least one visible event. Otherwise it keeps every object. While
some old upload is mentioned in no row that it can see, it also logs
`event_image_cleanup_refused` with the reason and the number of such uploads and
counts `periodic_task_event_image_cleanup_errors_total`; while every old upload
is visibly in use it stays quiet. A tenant setting such as `MVP_TENANT_ID` does
not lift the refusal: rows of another tenant or without a tenant stay hidden.

Where it may delete, it searches again for every 200 uploads right before it
deletes them. The task is cancelled after 30 seconds, so a run starts no new
batch once 15 seconds have passed: it logs `event_image_cleanup_out_of_time`
with the number left, and a later run takes them.

## Abandoned event drafts

The editor saves a new event as a hidden draft while its picture uploads and
publishes it afterwards. The same daily task first deletes a draft that was
never published, 24 hours after it was made, with its attachments and with the
pictures whose name carries the draft's own id (`event_<draft id>_*`). The owner
decided on 2026-12-29 that this also happens while row-level security filters
the session, as it does for every runtime login:

- Drafts are found and deleted within the tenant of the job (`MVP_TENANT_ID`).
  Drafts of another tenant stay.
- A picture or attachment stays when a row that the job can see names it.
- An event that was published once is never taken for a draft, also not after it
  is switched off, and neither are events from before this rule. A draft that
  has a registration stays. During an upgrade or a rollback an instance of the
  earlier release records no publication: a draft that it alone switches on and
  off again still counts as a draft.
- A run takes at most 500 drafts and starts no new one after 5 seconds
  (`abandoned_event_draft_cleanup_out_of_time`); a later run takes the rest.
- A file whose deletion fails is logged
  (`abandoned_event_draft_image_delete_failed`,
  `abandoned_event_draft_file_delete_failed`) and stays in storage. A picture
  left this way can be removed with the reclaim command.

## Operational consequence

The daily job runs at 02:00 UTC while `EVENT_IMAGE_CLEANUP_ENABLED` is on. It
considers only canonical upload names
(`event_<uuid>_<32 hex>.jpg|png|webp`) older than
`EVENT_IMAGE_ORPHAN_RETENTION_HOURS` (24) and leaves other objects under the
prefix alone. Under the normal runtime roles this search deletes nothing (only
abandoned drafts go, with their files), so storage use grows after image
replacements and event deletion until an operator runs the command below. The
signal is the log line, which names the command:

```bash
docker compose --profile prod -f docker-compose.yml -f docker-compose.go.yml -f docker-compose.prod.yml -f docker-compose.prod-tls.yml \
  logs backend | grep event_image_cleanup_refused
```

The counter is not exposed where `ENABLE_METRICS_ENDPOINT` is `false`, as in the
plain and production Compose files. Where Prometheus scrapes the backend
(`docker-compose.observability.yml`), the alert `EventImageCleanupRefused` also
shows it.

Do not add an age-only bucket lifecycle rule for this prefix: it also holds the
images of live events.

## Reclaiming by hand

`python -m app.management.reclaim_event_images` removes the unreferenced uploads
with a database login that sees every row. In the production Compose stack that
is the migration login: mount its URL file into a one-off backend container,
which already has the storage settings. Use the path that
`MIGRATION_DATABASE_URL_SOURCE_FILE` names on your host.

```bash
docker compose --profile prod -f docker-compose.yml -f docker-compose.go.yml -f docker-compose.prod.yml -f docker-compose.prod-tls.yml \
  run --rm --no-deps \
  -v /etc/university/secrets/migration_database_url:/run/secrets/migration_database_url:ro \
  -e DATABASE_URL_FILE=/run/secrets/migration_database_url \
  backend python -m app.management.reclaim_event_images
```

- The command first proves that row-level security does not filter the login and
  that at least one event is visible. Otherwise it stops, changes nothing, and
  exits with code 2.
- Without options it only reports the number, size and oldest upload, and prints
  a code made from the exact list. `--list` prints the keys.
- `--delete` removes them after you type the reported number. Without a terminal
  (`run -T`) pass the printed code, `--delete --confirm <code>`, with the same
  `--grace-hours`. If the list is no longer the one the code was made for,
  nothing is deleted: run the report again.
- `--grace-hours` (default `EVENT_IMAGE_ORPHAN_RETENTION_HOURS`, at least 1)
  leaves younger uploads alone, because their event may not be saved yet.
- An image counts as used while the 32 random characters of its name, followed
  by an image extension, appear in any text or JSON column of the database:
  addresses and texts of events, event files, news and stories, comments, chat
  messages, profiles, notifications, queued events. So an address written with
  escaped or percent-encoded punctuation counts too. The one text left out that
  could hold a name is the audit record of this command. In doubt an image is
  kept, so one that only an old message or log row names stays.
- Before each deletion it asks the database again and keeps an object that is
  now mentioned, and after it asks the object store whether the object is gone.
  The run stops when the store does not answer, when three deletions in a row
  have no effect, or when a query fails; it then exits with code 1.
- The audit log (`resource_type = 'event_image_storage'` in `data_access_logs`)
  keeps what the container output does not: `reclaim_started` lists the keys
  about to be deleted, `reclaim_finished` the deleted and the failed keys and the
  number not attempted. A key listed as failed may or may not be gone. Log
  lines can mask digit runs inside a key; take keys from the audit record.

The database URL is read from `DATABASE_URL_FILE` or `DATABASE_URL`; never pass
it as an argument. An event saved between the last check and the deletion of its
image is not protected, so run the command when editors are not working.

## Limits

No path makes the database reference check and the storage deletion atomic: a
reference inserted after the check is not seen. The application itself never
takes a privileged login.

The PostgreSQL regression uses the actual baseline, an ordinary non-bypass
role under FORCE RLS, hidden legacy references, and a genuine orphan. An
isolated fixture administrator provides the positive control; its privileges
are not part of the production cleanup path.
