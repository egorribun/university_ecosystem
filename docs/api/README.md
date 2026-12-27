# University Ecosystem API

The FastAPI application exposes the versioned REST surface under
`/api/v1`. The checked-in [OpenAPI 3.1 schema](../../frontend/openapi.json) is
the route and request/response source of truth; this page is an orientation,
not a second schema.

## Runtime documentation

In development, testing, or local environments the application serves:

- Swagger UI: `/api/docs`
- ReDoc: `/api/redoc`
- Raw schema: `/api/openapi.json`

Interactive documentation is disabled in other environments. Health probes are
available at `GET /health/live`, `GET /health/ready`, `GET /healthz`, and
`GET /ready`. The root endpoint is `GET /`.

## Authentication and cookies

Most `/api/v1` operations require the authenticated session established by
`POST /api/v1/auth/login/json` or the form-compatible
`POST /api/v1/auth/login`. Successful authentication sets the HttpOnly
`access_token_v2` cookie; the token is not returned in the JSON response.
Clients should send requests with their cookie jar enabled and must not copy
the token into local storage or an API payload.

The login/MFA flow may also set the short-lived `mfa_pre_auth_v1` cookie while
an MFA challenge is pending, and `trusted_device` when the user explicitly
chooses a trusted device; that cookie outlives `POST /api/v1/auth/logout`
(logout answers `Clear-Site-Data: "cache", "storage"`, deletes `access_token_v2`
and rotates the CSRF cookie, but does not clear every cookie), and the server
revokes trusted devices when MFA is reset, disabled or changed and when the
account email changes. A completed sign-in also sets `known_device` (HttpOnly,
90 days, replaced at every sign-in), which lets that browser skip the
account-wide sign-in delay and nothing else
([ADR-063](../adr/ADR-063-login-lockout-email-and-client-address.md)); logout
keeps it. A logout whose
session revocation fails answers 503, deletes `access_token_v2` and omits
`Clear-Site-Data`. `GET /api/v1/auth/csrf-cookie` establishes the
browser-readable CSRF cookie used by state-changing cookie-authenticated
requests. Cookie flags and lifetimes are environment configuration; consult
the OpenAPI responses and deployment configuration rather than assuming a
fixed domain or `Secure` setting in local development.

## Route index

The following route families are present in the current OpenAPI schema. Use
the schema for exact parameters, security requirements, status codes, and
models.

| Area | Paths and operations |
| --- | --- |
| Auth and MFA | `/api/v1/auth/login`, `/api/v1/auth/login/json`, `/api/v1/auth/logout`, `/api/v1/auth/register`, `/api/v1/auth/csrf-cookie`; MFA enrollment/verification under `/api/v1/auth/mfa/{email,totp,recovery-codes,step-up,verify}`; sessions under `/api/v1/auth/sessions` and `GET /api/v1/auth/session/signing-key` |
| Password | `POST /api/v1/password/forgot`, `POST /api/v1/password/reset` |
| Users and groups | `/api/v1/users`, `/api/v1/users/me`, `/api/v1/groups`, including profile, avatar/cover, email, password, data/audit export, and deletion operations |
| Campus and grades | `GET /api/v1/campus/config`, `POST /api/v1/grades`, and `PATCH /api/v1/grades/{grade_id}` |
| Events | `/api/v1/events`, `/api/v1/events/{event_id}`, `/api/v1/events/my`, `/api/v1/events/my/page`, `/api/v1/events/search/semantic`, `/api/v1/events/attendance`, the attendee's own check-in ticket at `/api/v1/events/{event_id}/ticket`, and event file/image operations |
| News | `/api/v1/news`, `/api/v1/news/{id}`, comments, likes, interactions, semantic search, and image upload operations |
| Stories | `/api/v1/stories`, `/api/v1/stories/{story_id}`, and cover upload |
| Schedule | `/api/v1/schedule`, `/api/v1/schedule/{id}`, `/api/v1/schedule/ics`, `/api/v1/schedule/mine`, `/api/v1/schedule/teacher-accounts`, `/api/v1/schedule/unlinked-teachers`, and `POST /api/v1/schedule/teacher-links` |
| Chats | `/api/v1/chats`, `/api/v1/chats/{chat_id}`, messages, attachments, participants, reactions, read/typing, clear, forward, and group-chat operations |
| Notifications | `/api/v1/notifications`, read/delete operations, `/api/v1/notifications/read-all`, `POST /api/v1/notifications/check-schedule`, and notification dead-letter operations |
| Push | `/api/v1/push/subscribe`, `/api/v1/push/unsubscribe`, `/api/v1/push/topics`, VAPID key, broadcast/test, and admin topic operations; at most ten devices per account |
| Search and statistics | `/api/v1/search`, `/api/v1/stats/{summary,attendance,grades,participation}` |
| Performance and media | `/api/v1/cwv/*`, `POST /api/v1/csp-report`, and `GET /api/v1/img/{path}` |
| WebSocket bootstrap | `POST /ws/ticket` issues a short-lived upgrade ticket; connect to `/ws/chat` on the same Caddy origin (`/ws` is the upstream path) |
| Admin read routes (both prefixes) | `GET /admin/audit`, `GET /admin/audit/time-travel`, `GET /admin/feature-flags`, `GET /api/v1/admin/audit`, `GET /api/v1/admin/audit/time-travel`, and `GET /api/v1/admin/feature-flags` |

The three listed admin GET/read routes appear under both the unversioned root and `/api/v1`. The feature-flags PATCH route at `/admin/feature-flags/{name}` (also `/api/v1/admin/feature-flags/{name}`) is intentionally excluded with `include_in_schema=False`, so it is not listed in the public OpenAPI route index. Internal routes are also excluded with `include_in_schema=False`. The backend GraphQL endpoint is not mounted in the MVP; see [ADR-046](../adr/ADR-046-codebase-consolidation-audit.md).

## Personal data export

`POST /api/v1/users/me/export` lists, among the account's data, the access-log
events in which it is the actor or the subject. `ip_address`, `user_agent` and
`context` are filled only for the account's own actions. Where somebody else
acted, for example by finding the person in the member search, they are `null`.

## Teacher accounts on lessons

A lesson may name its teacher's account (`teacher_id`, optional). The link only
lets the teacher find the lesson (`GET /schedule/mine`, used by search): it gives
no right to create, edit, delete or read anything else.

- An administrator may link any active teacher of the same tenant; a teacher may
  link only themselves. `teacher_id: null` in a `PATCH` removes the link.
- Students receive `teacher_id` as `null`.
- Lessons created before the field are linked by name:
  `GET /schedule/unlinked-teachers` lists the names, and
  `POST /schedule/teacher-links` sets one account on every unlinked lesson with
  exactly that name. Nothing is matched automatically.
- Lessons of namesakes share one name and are linked together. The list shows
  the number of lessons and their groups before linking; check them first,
  because there is no bulk undo (each lesson is then edited on its own).
- Deleting or anonymising an account clears its links. An account that is no
  longer an active teacher gets no lessons from `GET /schedule/mine`.

## Edits of news and events made at the same time

Every news item and event carries `version`, a value that changes when one of
the fields an editor can change changes. Likes, comments, registrations,
attached files and background processing leave it alone, and every language of
one record has the same value.

`PATCH /api/v1/news/{id}` and `PATCH /api/v1/events/{event_id}` accept it back
as a precondition: `If-Match: "<version>"`, the `version` member of the response
body, not the `ETag` header of a `GET`.

- The version is compared with the row locked for the update, so of two saves
  made from one version exactly one is applied.
- The other one answers `412 Precondition Failed` with a problem body of type
  `https://api.university.edu/probs/edit-conflict`; nothing is changed. Read
  the record again before deciding what to send.
- A save that is sent again after its answer was lost answers 200 and writes
  nothing when the record already holds every value it asks for.
- Without `If-Match` the update is applied as before, so earlier clients keep
  working.

## Request examples

See [API examples](../API_EXAMPLES.md) for cookie-aware login, MFA, event,
notification, and WebSocket-ticket requests. Examples use placeholders and
never contain real credentials or tokens.
