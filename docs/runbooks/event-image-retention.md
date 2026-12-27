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

The daily task over `tmp/event_images/` (02:00 UTC,
`EVENT_IMAGE_CLEANUP_ENABLED`) follows the same boundary. It considers only its
own canonical upload names (`event_<uuid>_<32 hex>.jpg|png|webp`) that are older
than `EVENT_IMAGE_ORPHAN_RETENTION_HOURS` (24) and leaves other objects under the
prefix alone. Before it deletes anything it requires
`row_security_active('events')` to be false and at least one visible event.
Otherwise it keeps every object, logs
`event_image_cleanup_refused` with the reason and the number of old candidates,
and counts `periodic_task_event_image_cleanup_errors_total`. A tenant setting
such as `MVP_TENANT_ID` does not lift the refusal: rows of another tenant or
without a tenant stay hidden.

## Operational consequence

Under the normal runtime roles nothing reclaims these deferred images. Storage use
can grow after image replacements and event deletion. Do not add an age-only
bucket lifecycle rule for this prefix: old objects can still have live
references. A future reclamation process must establish global reference
visibility, preserve canonical ownership checks, and coordinate with writers
before it can safely reclaim candidates.

This change does not make the database reference check and storage deletion
atomic. In particular, it does not resolve concurrent reference insertion after
the check under an already-unfiltered session or on SQLite. No production
privilege escalation or concurrency-safety guarantee is introduced.

The PostgreSQL regression uses the actual baseline, an ordinary non-bypass
role under FORCE RLS, hidden legacy references, and a genuine orphan. An
isolated fixture administrator provides the positive control; its privileges
are not part of the production cleanup path.
