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
`pg_catalog.row_security_active('events')` is explicitly false for the current
database session. The unqualified relation name matches the ORM lookup.
A tenant-filtered empty result is not evidence that an object is globally
unreferenced. Unknown database dialects and failed visibility checks retain the
object. SQLite keeps its existing unfiltered reference lookup.

The application does not acquire a privileged role, disable RLS, or change
policies. A normal role subject to FORCE RLS therefore retains **all** replaced
or deleted event images, including genuine orphans. The database event update
or deletion still completes. Canonical ownership and reference checks remain
mandatory when the current session already has complete visibility.

## Daily cleanup of abandoned uploads

The daily task over `tmp/event_images/` follows the same boundary. Before it
deletes anything it requires `row_security_active('events')` to be false and at
least one visible event. Otherwise it keeps every object, logs
`event_image_cleanup_refused` with the reason and the number of old candidates,
and counts `periodic_task_event_image_cleanup_errors_total`. A tenant setting
such as `MVP_TENANT_ID` does not lift the refusal: rows of another tenant or
without a tenant stay hidden.

## Operational consequence

The daily job runs at 02:00 UTC while `EVENT_IMAGE_CLEANUP_ENABLED` is on. It
considers only canonical upload names
(`event_<uuid>_<32 hex>.jpg|png|webp`) older than
`EVENT_IMAGE_ORPHAN_RETENTION_HOURS` (24) and leaves other objects under the
prefix alone. Under the normal runtime roles it deletes nothing, so storage use
grows after image replacements and event deletion until an operator runs the
command below. The signal is the log line, which names the command:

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
  that at least one event is visible. Otherwise it stops and changes nothing.
- Without options it only reports the number, size and oldest upload. `--list`
  prints the keys.
- `--delete` removes them after you type the reported number. Without a terminal
  (`run -T`) pass it as `--confirm <number>`; a different number deletes nothing.
- `--grace-hours` (default `EVENT_IMAGE_ORPHAN_RETENTION_HOURS`, at least 1)
  leaves younger uploads alone, because their event may not be saved yet.
- An image counts as used while its name appears in an address or in the text of
  a news item, an event, an event file or a story.
- Before each deletion it asks the database again and keeps an object that is
  now mentioned. A failing query stops the run. The number of deleted, kept
  and failed objects goes to the log and, with the start of the run, to the audit
  log (`event_image_storage`).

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
