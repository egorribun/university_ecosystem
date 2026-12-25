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
images. Under `tmp/event_images/`, it deletes only its own canonical upload
names (`event_<uuid>_<32 hex>.jpg|png|webp`) that no visible event references
and that are older than `EVENT_IMAGE_ORPHAN_RETENTION_HOURS` (24), leaving other
objects under the prefix alone. It does not use the `row_security_active` check
above: it reads references in the `MVP_TENANT_ID` tenant, so it sees every event
only when that variable is set and the deployment has that one tenant. When it
cannot see every event — if `MVP_TENANT_ID` is unset on PostgreSQL under the
normal API role (which is not in `ue_rls_bypass` and therefore sees no events)
or if a second tenant exists — it treats hidden references as unreferenced and
deletes live images that events still use. The job also takes no lock against a
writer, so it does not serialize concurrent reference updates between the
database query and storage deletion. Do not add an age-only bucket lifecycle
rule for this prefix: it also holds the images of live events.

This change does not make the database reference check and storage deletion
atomic. In particular, it does not resolve concurrent reference insertion after
the check under an already-unfiltered session or on SQLite. No production
privilege escalation or concurrency-safety guarantee is introduced.

The PostgreSQL regression uses the actual baseline, an ordinary non-bypass
role under FORCE RLS, hidden legacy references, and a genuine orphan. An
isolated fixture administrator provides the positive control; its privileges
are not part of the production cleanup path.
