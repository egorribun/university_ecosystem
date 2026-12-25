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

## Operational consequence

A daily job (02:00 UTC, `EVENT_IMAGE_CLEANUP_ENABLED`) reclaims these deferred
images. It deletes objects under `tmp/event_images/` that no event references
and that are older than `EVENT_IMAGE_ORPHAN_RETENTION_HOURS` (24). It does not
use the `row_security_active` check above: it reads the references in the
configured MVP tenant (or with the RLS bypass when no tenant is configured), so
it is complete only while the deployment has one tenant. Do not add an age-only
bucket lifecycle rule for this prefix: it also holds the images of live events.

This change does not make the database reference check and storage deletion
atomic. In particular, it does not resolve concurrent reference insertion after
the check under an already-unfiltered session or on SQLite. No production
privilege escalation or concurrency-safety guarantee is introduced.

The PostgreSQL regression uses the actual baseline, an ordinary non-bypass
role under FORCE RLS, hidden legacy references, and a genuine orphan. An
isolated fixture administrator provides the positive control; its privileges
are not part of the production cleanup path.
