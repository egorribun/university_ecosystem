# ADR-008: SpiceDB for Relationship-Based Access Control (ReBAC)

## Status
Accepted (2026-03-17)

## Context

The initial authorization model used a flat `user.role` column (`admin`, `teacher`, `student`) checked inline in route handlers. This model fails to capture:

- Resource-level permissions (student can view chat A but not chat B)
- Delegated permissions (teacher can manage students in their own courses only)
- Cross-resource relationships (chat participants inherit permissions from course enrollment)
- Audit trail (no record of who changed which permission when)

A purely RBAC model (Casbin, custom middleware) lacks the graph traversal needed to answer "does user X have permission Y on resource Z given transitively inherited memberships?"

## Decision

Adopted **SpiceDB** (authzed/spicedb) as the authorization service, using gRPC via `authzed-py`.

**Key implementation choices:**

1. **gRPC async channel** — one process-wide `grpc.aio.Channel` that the Dishka APP-scoped `SpiceDBProvider` borrows and hands to the REQUEST-scoped `PermissionChecker`, never blocking the asyncio event loop. The lifespan shutdown closes it.
2. **Hard per-call timeout** — `asyncio.timeout(2.0)` wraps each `CheckPermission` call. A slow SpiceDB never blocks a request indefinitely.
3. **Circuit breaker** — `CircuitBreaker("spicedb", failure_threshold=3, recovery_timeout=15s)` — after 3 consecutive failures, the circuit opens and subsequent calls bypass the network.
4. **Two-tier grace-period cache:**
   - Ordinary ALLOW results: outage fallback accepts a cached live decision at most 45s old, then fails closed; `admin` ALLOW results require a live check.
   - DENY results: cached max 60s (safe to serve stale longer — worst case blocks a legitimate user temporarily)
5. **LRU cache** — `OrderedDict` bounded at 10,000 entries (~2 MB) to prevent OOM.
6. **`check_admin` fails CLOSED** — local `user.role` column is never the sole gate for privileged operations.

**Operational recovery bound:** Ordinary ALLOW fallback is bounded by 45s since the cached live check, not since outage onset; `admin` ALLOW results require a live SpiceDB check. The code exports the ordinary bound as `SPICEDB_MAX_TOLERABLE_DOWNTIME_SECONDS`.

## Alternatives Rejected

- **Casbin** — No graph/relationship model; flat RBAC only.
- **OPA (Open Policy Agent)** — Excellent for policy-as-code, but lacks native relationship traversal (requires building relationship tables manually in Rego).
- **Custom RBAC** — Would require building graph traversal and audit infrastructure ourselves.
- **Oso** — Good ReBAC support but less mature Go/Python dual-stack integration.

## Consequences

**Positive:**
- Native relationship graph (course → chat → participant) without manual joins.
- Centralized permission store; all services check the same SpiceDB instance.
- Audit log built into SpiceDB schema.

**Negative:**
- Additional infrastructure dependency (SpiceDB + its PostgreSQL datastore).
- 2s timeout ceiling on permission checks — operations that need many checks may accumulate latency.
- Grace cache can serve a revoked ordinary ALLOW until its cached live decision reaches 45s old; `admin` ALLOW results do not use stale fallback.

## Implementation

- `app/auth/rbac.py` — `PermissionChecker`, grace cache, circuit breaker
- `app/core/spicedb.py` — gRPC channel factory with keepalive options
- SpiceDB schema: `schema.zed`
- `app/auth/relationships.py` — event `creator` / `attendee` relationship writer

## 2026-11-14: relationship writes

`schema.zed` grants event permissions through the `event#creator` and `event#attendee` relations, but no application code wrote them before this addendum. Creators were denied PATCH/DELETE on their own events, and attendees could not view event files; only admins passed through `semester->admin`. The writes below close that gap.

- **Creator (best effort, backend request path).** `EventService.create_event` TOUCHes `event:{id}#creator@user:{created_by}` after the event commit. A write that ends on a transient failure or its time bound gets one more full write after a short pause (`CREATOR_SYNC_ATTEMPTS = 2`). A failure that remains logs `event_creator_relationship_sync_failed` and does not fail the request. A missing creator is a no-op.
- **Attendee (best effort, backend request path).** Attendance has no domain event. `register_attendance` TOUCHes `event:{id}#attendee@user:{uid}` after the participation commit, and `unregister_attendance` DELETEs it. A failure logs `event_attendee_relationship_sync_failed` and does not fail the request.
- **Backend owns relationship writes.** No outbox handler delivers these relationships. This is an application ownership boundary, not proof of network isolation: the base Compose services share `db_net`, the full Compose services share `internal`, and the existing Helm outbox policy permits SpiceDB TCP/50051. Those paths do not authorize moving relationship writes into the outbox worker. Changing worker responsibilities or networking is out of scope for this addendum.
- **Backfill repairs missing grants only.** `scripts/backfill_event_relationships.py` TOUCHes creator relations for every event with `created_by` and attendee relations for every attendance row. It runs under the configured MVP tenant context (`tenant_id_ctx`, validated by `require_mvp_tenant`) and never enables the RLS bypass. Attendance has no tenant column or RLS policy of its own, so attendee pages join both tenant-visible events and users before pagination. Pages are keyset-ordered by primary key, and writes are chunked below SpiceDB's per-request update limit. Repeated TOUCHes are idempotent for an unchanged database, but the script does not remove stale relations. Run it with membership changes quiesced; a concurrent removal can otherwise be followed by a stale TOUCH.
- **Consistency.** `PermissionChecker` uses SpiceDB's default consistency, which minimizes latency. A new attendee may therefore need a few seconds before the attendee view check passes, and a new group participant may see the same delay. The event `edit` and `delete` checks request `fully_consistent` (2026-11-29 for delete, 2026-12-03 for edit), so a creator can change or delete an event right after creating it. Relationship writes do not keep their ZedToken, so checks do not request `at_least_as_fresh`.
- **Unresolved revocation gap.** A failed best-effort TOUCH leaves a missing grant that the backfill can restore. A failed DELETE after attendance cancellation or a group move leaves a stale grant that neither backfill removes; this can continue granting `event#view` or the old `group#view`. Concurrent request-path writes can also arrive out of commit order. These are not bounded by the permission-check grace-cache TTL because the stale relation remains in SpiceDB. Durable revocation reconciliation or an authoritative membership check is still required before treating this writer as a complete access-synchronization solution. Deleting an event also leaves its creator relation, although no live event row exposes that deleted ID.
- **Operator correlation (2026-11-29).** The three failure warnings carry no account, group or event identifiers. They carry keyed references from `app.core.log_reference.log_reference`: `relationship_ref` for creator and attendee writes, `delete_ref` and `touch_ref` for a group move. To find a stale grant, an operator with `SECRET_KEY` recomputes the reference for each relationship SpiceDB still holds and matches the logged value. This makes a failed DELETE findable; it does not reconcile it.
- **Group participants.** `group:{group_id}#participant@user:{user_id}` is the membership relation that `group#view` (`schema.zed`) grants schedule access through. Before this change no code wrote it, so non-admin students received an empty GraphQL group schedule. `sync_group_participant(user_id, old_group_id, new_group_id)` in `app/auth/relationships.py` DELETEs the old membership and TOUCHes the new one in a single WriteRelationships request. It is a no-op when the group is unchanged or absent, and it is best effort: a `RelationshipWriteError` logs `group_participant_relationship_sync_failed` and is swallowed.
- **Group call sites.** The sync runs in the registration API handler (`app/api/auth/login.py`) after `UserComplianceService.register_user` returns, in the admin create-user API handler (`app/api/users.py`) after `UserComplianceService.create_user` returns (both old `None`), and in `UserProfileService.admin_update_user` after commit (old value captured before the update). The compliance service itself is unchanged. The self-service profile update cannot change `group_id`, so it has no call site.
- **Group backfill.** `scripts/backfill_group_participants.py` TOUCHes a participant relation for every user with a non-null `group_id`. It reuses the keyset pager and chunked writer from `scripts/backfill_event_relationships.py`, runs under the MVP tenant context, and never enables the RLS bypass. Reruns are idempotent for unchanged memberships; old-group grants and concurrent membership changes retain the revocation limits above. The backend GraphQL endpoint remains unmounted in the MVP, so group schedule access through that endpoint is not an accepted live product surface.

## 2026-11-14: event-file membership guard

The HTTP event-file download route (`download_event_file`) now requires
current primary-database attendance before
using the `event#attendee` grant. `EventRepository.has_current_attendance`
executes a fresh scalar query joining both tenant-visible Event and User rows;
it does not consult an ORM relationship, identity-map membership, or a read
replica. Parent-event existence and download-path validation still precede this
authorization, and attachment rows/storage are accessed only after it succeeds.

Current attendees retain the existing `event#view` check. Other callers use the
additive `event#view_without_attendee` permission, whose expression is exactly
`creator + semester->admin + campus->view + tenant->view`. The existing `view`
permission is unchanged. SQL presence never grants access by itself, and all
independent creator and inherited graph grants remain valid. The repository's
membership writers derive attendee relationships from SQL; no independent
manual attendee-grant workflow is introduced by this change.

PermissionChecker already keys its grace cache by permission. A former attendee
therefore cannot reuse a cached `view` ALLOW when the new scalar query finds no
attendance. Membership-query failures, or authorization-service failures without
valid permission-specific grace, return 503 without falling back to `view`; an
explicit graph denial remains 403. A missing additive permission with a cold
cache fails closed. Existing grace and consistency behavior for independent
graph grants is unchanged: a previously allowed `view_without_attendee` result
can retain its ordinary 45-second grace, including during a schema error.

The guarantee begins when a fresh primary membership read observes a committed
cancellation: failed DELETEs and subsequently reordered TOUCHes cannot grant
these file reads solely through the obsolete attendee relation. Requests whose
membership read overlaps cancellation can have authorized before it. This does
not retract in-flight reads or bytes already delivered. This repair does not
reconcile stale graph tuples, make best-effort writes durable, or activate the
unmounted group GraphQL surface; those limitations remain as recorded above.

Roll out the additive schema first and readers second. Existing readers remain
exposed until every serving API instance is replaced. Rolling a reader back
reopens the old authorization path. Removing the new permission causes
fail-closed unavailability once any permission-specific grace expires; it never
enables fallback to attendee-based `view`. Source changes alone do not establish
deployment or release acceptance. Before acceptance, verify the
exact schema with the pinned runtime, exercise revoked-attendee/cache/alternate
grant cases, and run the current-source integration and required checks. Primary
PostgreSQL/RLS and deployed-reader evidence must be reported separately from
hermetic SQL tests or an in-memory SpiceDB proof.

## 2026-12-02: operator-managed admin grants

`check_admin` evaluates `semester:current#admin`. That grant is managed by the
operator outside the backend (`scripts/seed_live_authorization.py` writes the
seeded admin's); no code under `app/` writes or deletes it. To keep the
`users.role` column from diverging from the grant, `admin_update_user`
(`PATCH /api/v1/users/{user_id}`) rejects any role change to or from `admin`
with 400 `errors.users.admin_role_change_forbidden` and applies nothing.
Changes between other roles are unaffected. Granting or revoking admin access
means changing both the SpiceDB relationship and the role column operationally.

Since 2026-12-30 `POST /api/v1/users` refuses the role `admin` with the same
error. An administrator account comes only from the operator: the `create-admin`
command or an admin invite of the backend CLI, followed by the SpiceDB grant.

## 2026-12-20: shared channel ownership

`app.core.spicedb` owns the single `grpc.aio.Channel` per process and opens it lazily for the first caller. Request authorisation (`SpiceDBProvider`, APP scope), the `/healthz` diagnostics probe, the relationship writers and the backfill scripts share it; the permission Watch stream opens its own channel. The provider only borrows the channel and never closes it. In the API process `close_global_spicedb_channel` in the lifespan shutdown closes it once, after the Dishka container, and drops the reference even if the close fails. Nothing warms the channel at startup: `/health/ready` does not probe SpiceDB, so the first authorised request opens it unless a probe or writer ran earlier. The standalone `app.worker` does not acquire the channel today and does not close it. Transport options, fail-closed handling, the 2 s call timeout, the circuit breaker and the consistency mode are unchanged.

## 2026-12-27: unused definitions and relations are removed

`schema.zed` no longer defines `folder`, `document` or `resource`, `tenant` lost
`auditor` and `campus` lost `faculty`. No code asks about any of them and no code
writes them, so the checks the application makes (`semester`, `event`) answer as
before for everything it wrote itself. `course` stays because `group` refers to
it.

**Upgrading a store.** Write the new schema with the usual tool. SpiceDB refuses
(`INVALID_ARGUMENT`) to drop a definition or a relation while a relationship of
it exists, and it names such a relationship; a refused write changes nothing.
This happens only where an operator added one by hand, and that account loses
what the relationship granted. Delete them with `DeleteRelationships`, filtered
by resource type `folder`, by resource type `document`, by resource type
`resource`, by resource type `tenant` with relation `auditor` and by resource
type `campus` with relation `faculty`, then write the schema again. Rolling back
is writing the previous schema, which only adds to this one.

## 2026-12-30: remaining unused definitions and relations are removed

`schema.zed` no longer defines `tenant`, `campus` or `course`. `semester` lost
`campus` (and its `campus->view` / `campus->manage` branches), `group` lost
`course`, `campus` and `manage` (and its `course->view` / `campus->admin`
branches), and `event` lost `tenant` and `campus` (and their `campus->*` /
`tenant->*` branches). No application code asks about or writes those types or
relations, so the checks the application makes (`semester`, `event`) and the
relations it writes (`event#creator`, `event#attendee`, `group#participant`)
answer as before for everything it wrote itself.

**Upgrading a store.** Write the new schema with the usual tool (`WriteSchema`).
SpiceDB refuses (`INVALID_ARGUMENT`) to drop a definition or a relation while
a relationship of it exists, and it names such a relationship; a refused write
changes nothing. This happens only where an operator added one by hand, and that
account loses what the relationship granted. Delete them with
`DeleteRelationships`, filtered by resource type `tenant`, `campus` and
`course`, by resource type `semester` with relation `campus`, by resource type
`group` with relations `course` and `campus`, and by resource type `event` with
relations `tenant` and `campus`, then write the schema again. Rolling back is
writing the previous schema, which only adds back what was removed.
