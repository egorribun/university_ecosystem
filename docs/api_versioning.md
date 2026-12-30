# API versioning and compatibility

## Current contract

The FastAPI application publishes semantic API version `1.1.1`. This API contract version is separate from the MVP release version `1.0.0`. Its REST
surface is mounted under `/api/v1`; health, WebSocket, and well-known
discovery endpoints intentionally use infrastructure-specific root paths. The
backend has no GraphQL endpoint; see
[ADR-046](adr/ADR-046-codebase-consolidation-audit.md). Interactive
documentation and `/api/openapi.json` are available only in development-like
environments.

The implementation lives in
[`app/main.py`](../app/main.py), while the version and prefix constants are
defined in [`app/core/versioning.py`](../app/core/versioning.py).

## Compatibility policy

- Breaking request, response, or route changes require a new major API version
  and a separately mounted router under its own versioned prefix.
- Backward-compatible endpoints and optional fields increment the minor
  version. Compatible fixes increment the patch version.
- `/api/v1` is the only API version and no successor is mounted, so its
  responses carry no `Deprecation`, `Sunset` or successor-version `Link`
  header. Add them only together with an announced migration window, during
  which `/api/v1` remains mounted.
- Infrastructure endpoints must keep stable paths unless every in-repository
  and deployed consumer is migrated together.

## Marked for removal (2026-12-29)

`GET /api/v1/auth/mfa/totp` is still served and behaves as before. The OpenAPI
document marks it `deprecated` because the next change removes it: the website
reads `totp_enrollments` of the profile instead. The routes that enrol, cancel
and disable an authenticator stay.

## Removed in 1.1 (2026-12-28)

These operations are gone. The OpenAPI document marked them `deprecated` one
change earlier: the compatibility check lets an operation disappear only after
the base branch marks it, so that change reaches `main` first:

- `GET /admin/audit` and `GET /admin/feature-flags`, the copies without the
  `/api/v1` prefix. `/api/v1/admin/audit` stays; the
  `/api/v1/admin/feature-flags` API was removed separately.
- `GET /api/v1/events/{event_id}/files`. An event's files still come with the
  event itself.
- `GET /api/v1/notifications/admin/dead-letter`,
  `POST /api/v1/notifications/admin/dead-letter/retry` and
  `POST /api/v1/notifications/admin/dead-letter/purge`.

## One-time v1 security exception: directory search (2026-10-17)

The owner approved a narrow restriction in the existing v1 API:
authenticated non-admin `GET /api/v1/users` requests must use an effective
name query of at least two Unicode code points after trimming. Existing
normalization is preserved: a non-empty `full_name` takes precedence and legacy
`search` is its fallback. The authorization check runs before repository
access, including requests with `after_id`.

Administrator behavior and service-internal calls with `current_user=None`
remain unchanged. The restriction matches the existing two-character
add-member UI. It intentionally rejects formerly accepted one-character
non-admin requests without changing the OpenAPI schema or API version.
This owner-approved security exception is specific to directory search, not a
general permission to make incompatible v1 changes.

This does not establish prevention of bulk harvesting: longer substring
queries and repeated cursor pages can still retrieve matching public
profiles. Broader directory scoping or dedicated anti-abuse limits require
a separate policy decision.

## My-events paging and v1 limit exception

`GET /api/v1/events/my/page` provides cursor-based paging and server-side
category and date filters. `limit` is 1–100 (default 20). The response contains
`items`, `total` (null), `limit`, `cursor`, `next_cursor`, and `has_more`.
Clients should follow `next_cursor` until `has_more` is false, keeping the same
locale, filters, sort, limit, and upcoming cutoff for each cursor chain.
`lang` selects the response locale using the existing locale fallback rules.
`newest` and `upcoming` retain ascending start-time and ID order;
`newest_desc` adds descending start-time and ID order. `popular` uses actual
attendance counts and server ordering. Page items expose those actual counts.

The owner approved a narrow, intentional v1 compatibility exception for
`GET /api/v1/events/my`: accounts with up to 100 registrations still receive
the complete array in ascending start-time and ID order, with the legacy zero
participant counts. An account with more than 100 receives HTTP 409 with
problem code `events_my_pagination_required`, `legacy_limit: 100`,
`pagination_url: /api/v1/events/my/page`, and a `Link` to the page endpoint.
This changes behavior for existing array clients with more than 100 entries;
they must migrate to the page endpoint and handle its cursor and filters. The
exception is specific to the My-events list and does not authorize other v1
breaks.

Both My routes and event detail read fresh data before deriving an ETag. They
do not reuse a server-side cached payload, and send `Cache-Control: private,
no-store`. Conditional 304 responses are based on the freshly derived payload;
overflow is checked before returning a legacy 304. This contract describes the
source change, not a claim that deployed clients have already migrated.

## v1 route removal: semantic search (2026-12-26)

The owner decided to remove semantic search. `GET /api/v1/news/search/semantic`
and `GET /api/v1/events/search/semantic` no longer exist. The frontend never
called them. `GET /api/v1/search` and the `search` parameter of
`GET /api/v1/events` stay. This exception is specific to these two routes.

## v1 route removal: notification dead-letter queue (2026-12-27)

The owner decided to remove the unused notification dead-letter queue backed by
`notification_queue_jobs`. `GET /api/v1/notifications/admin/dead-letter`,
`POST /api/v1/notifications/admin/dead-letter/retry`, and
`POST /api/v1/notifications/admin/dead-letter/purge` no longer exist. The general
dead-letter queue (`/api/v1/admin/dlq`, `dead_letter_jobs`) stays. Revision
`202612270002` erases the rows of `notification_queue_jobs`; a later release
drops the empty table. This exception is specific to these three routes.

## v1 route removal: event file list and unused parameters (2026-12-27)

The owner decided to remove what the site, the tests and the tools never used.
`GET /api/v1/events/{event_id}/files` no longer exists; an event's files still
come with the event and are downloaded by name. The administrative routes are
served only under `/api/v1/admin`, no longer also under `/admin`. The
`skip_cache` query parameter of the `/api/v1/stats` routes is ignored. This
exception is specific to these removals.

## Enforcement

The canonical OpenAPI snapshot is
[`tests/contracts/snapshots/api_openapi_v1.json`](../tests/contracts/snapshots/api_openapi_v1.json).
[`tests/contracts/test_openapi_contract.py`](../tests/contracts/test_openapi_contract.py)
checks semantic versioning, required route groups, operation completeness and
backward compatibility. The comparison accepts additive changes but rejects
removed or changed snapshot fields.

## Release checklist

1. Classify the OpenAPI diff as patch, additive minor, or breaking major.
2. Update `API_VERSION` for an intentional contract release.
3. Regenerate the snapshot only after reviewing the normalized schema diff.
4. For a breaking release, add a new versioned router and migration guidance;
   do not silently rewrite the v1 contract.

## Event datetime validation (API 1.1.1)

Event creation and public updates reject mixed timezone-aware and naive
start/end pairs with a validation error (HTTP 422), rather than leaking a
comparison TypeError. All-naive and all-aware pairs retain their existing
ordering semantics. Public updates still require both non-null endpoints
when either is supplied; title-only and internal partial-time updates remain
unchanged. The timezone correction does not modify stored data. String-input
bounds are governed by the separate owner-approved exception below.


## One-time v1 input-bound exception: events (2026-10-21)

The owner explicitly approved restricting event creation and
updates in the existing v1 API after reviewing the compatibility impact.
The migrated Event columns have no string-length bound, even though ORM metadata
declares lengths; these request limits are therefore a deliberate narrowing,
not merely enforcement of an already universal database constraint.
This exception is limited to event string inputs and does not authorize other
breaking v1 changes. API 1.1.1 retains the separately verified timezone patch.
Revision `202612130001` later added a matching `length(<column>) <= <limit>`
CHECK constraint for each of these columns, so PostgreSQL now enforces the same
limits as the request schemas; it changes no accepted request.

After inherited whitespace trimming and the existing field sanitizers:
- title, title_en, location, location_en and speaker are bounded to 512 characters;
- event_type and event_type_en are bounded to 128 characters;
- image_url is bounded to 2048 characters.

Non-space overflow is rejected as a validation error (HTTP 422).
For compatibility with bounded character-column storage, only excess U+0020 spaces
exposed by later CleanStr control removal are normalized to the bounded
prefix; spaces inside that prefix remain intact. Non-space characters are
never silently truncated. Ordinary edge whitespace retains its existing
normalization, and optional whitespace-only text still becomes None.
These are post-normalization bounds, not a raw-input JSON Schema maxLength:
raw input can be longer while normalizing to a valid stored value.

Description/about Text fields and their translations remain uncapped.
No migration, existing-row rewrite, truncation or deletion is part of this
change. Existing long rows remain readable, and omitted fields in a partial
update are not newly validated or rewritten. Only newly supplied bounded
fields are subject to the input rules.

Validation messages use the existing schema-level translation convention:
without request locale context, they default to English. Both English and
Russian dictionary entries exist; this change does not add Accept-Language
propagation into Pydantic validation.

## One-time v1 input-bound exception: chat attachment file names (2026-12-13)

The owner approved bounding `attachments.filename` at 255 characters in the
existing v1 API. `POST /api/v1/chats/{chat_id}/messages` answers HTTP 422 with
`errors.files.filename_too_long` when an uploaded part's file name is longer, before
any scan or storage work; earlier requests with such a name were accepted. NTFS,
ext4 and APFS cap a name at 255 characters, so a browser file input cannot send
one, and no request or response schema changes. The same revision
(`202612130001`) bounded the nine `spotify_integrations` text columns, whose
values came from the Spotify API rather than from a client request; the writer
fitted them to their bounds, so no request was affected (revision `202612220001`
later erases those rows and `202612220002` drops the table). This exception is limited to the attachment file name and does not
authorize other breaking v1 changes.

## One-time v1 removal exception: Spotify integration (2026-12-22)

The owner decided to remove the Spotify integration completely in the existing v1
API ([ADR-062](adr/ADR-062-remove-spotify-integration.md)). The operations were
marked `deprecated` in the change before the removal. The `/api/v1/spotify/*`
routes are gone and answer HTTP 404; a client of an earlier release that still
calls them must treat that as the integration being unavailable. The user fields
`spotify_connected`, `spotify_display_name` and `spotify_is_connected` are gone
from the user responses; a client treats a missing field as not connected. This
exception does not authorize other breaking v1 changes.

## One-time v1 removal exception: unused operations (2026-12-26)

The owner decided to remove operations of the existing v1 API that the site never
calls, together with the code only they used. A removed operation is no longer
served and no replacement is offered. Its old address is answered like any other
request without an operation of its own: HTTP 404 or 405, or, for
`/api/v1/schedule/ics`, which now falls under `/api/v1/schedule/{id}`, an authentication or
validation error. Removed:

- `GET /api/v1/admin/audit/time-travel` (also without the `/api/v1` prefix).
- `GET /api/v1/schedule/ics`. It is no
  longer an anonymous read at the gateway.
- `GET /api/v1/users/audit/export`.
- `POST` and `DELETE /api/v1/users/me/cover`. The user responses no longer carry `cover_url` and
  `cover_url_optimized`: revision `202612260001` drops the column. Registration
  and account creation no longer accept `cover_url`.
- `POST /api/v1/push/broadcast`. Release announcements stay at
  `POST /api/v1/push/admin/releases`.
- `POST /api/v1/push/admin/disable-user`.
  The admin topic operations stay.

This exception is limited to the operations listed here and does not authorize
other breaking v1 changes.

## One-time v1 removal exception: browser speed measurement intake (2026-12-27)

The owner decided to remove the intake of browser speed measurements from the
existing v1 API because the report workflow and export endpoint are gone and
nothing reads the stored observations any more. Both operations were marked
`deprecated` before removal and no replacement is offered. Removed:

- `POST /api/v1/cwv/envelope` (now answered with HTTP 401 when unauthenticated
  at the gateway or HTTP 404/403 when forwarded to the backend).
- `POST /api/v1/cwv/observations` (same).

Revision `202612270010` drops the `cwv_observations` table; downgrade recreates
it empty. This exception is limited to these two operations and does not
authorize other breaking v1 changes.

## One-time v1 removal exception: own data export and account deletion (2026-12-27)

The owner decided that a person's own data export and own account deletion
leave the product
([ADR-065](adr/ADR-065-remove-own-data-export-and-account-deletion.md)).
`POST /api/v1/users/me/export` and `POST /api/v1/users/me/delete` are no longer
served, no replacement is offered, and the site never called them. Both were
marked `deprecated` in the change before the removal. Their old addresses are
answered like any other request without an operation of its own: HTTP 404.
Administrators keep `DELETE /api/v1/users/{user_id}`. This exception is limited to
these two operations and does not authorize other breaking v1 changes.

## One-time v1 removal exception: feature flags (2026-12-27)

The owner decided to remove feature flags completely
([ADR-009](adr/ADR-009-openfeature-feature-flags.md)). No flag had ever been
registered and no behaviour depended on one. `GET /api/v1/admin/feature-flags`
and `PATCH /api/v1/admin/feature-flags/{name}` are no longer served and no
replacement is offered. Their old addresses are answered like any other request
without an operation of its own: HTTP 404. This exception is limited to these
two operations and does not authorize other breaking v1 changes.
