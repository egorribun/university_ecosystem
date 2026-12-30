# API Examples

These examples follow the checked-in [OpenAPI schema](../frontend/openapi.json).
Use `/api/openapi.json` from a development instance for the live schema. All
identifiers and tokens below are placeholders.

## Login and MFA

### JSON login

```http
POST /api/v1/auth/login/json
Content-Type: application/json

# pragma: allowlist nextline secret -- documentation-only placeholder; never use as a credential
{"email":"student@example.com","password":"replace-me","trust_device":false}
```

The successful response contains the user/session payload and sets the
HttpOnly `access_token_v2` cookie. It does not return a bearer token field in
the JSON body. Keep the response cookie in the client cookie jar.

If another factor is required, the endpoint returns `202 Accepted` with a
challenge envelope similar to:

```json
{
  "status": "mfa_required",
  "user_id": "00000000-0000-0000-0000-000000000000",
  "session_id": "00000000-0000-0000-0000-000000000000",
  "default_method": "totp",
  "methods": [{
    "method": "totp",
    "challenge_token": "placeholder-challenge-token",
    "challenge_expires_at": "2026-01-01T00:00:00Z",
    "revision": 1
  }]
}
```

Verify the challenge with the method returned by the server:

```http
POST /api/v1/auth/mfa/verify
Content-Type: application/json
Cookie: mfa_pre_auth_v1=<challenge cookie>

{"method":"totp","challenge_token":"<challenge token>","code":"123456"}
```

The same operation accepts `email_otp` or `recovery_code` when the challenge
and account support that method. A recovery code is single-use. The form login
endpoint is `POST /api/v1/auth/login` with form fields `username`, `password`,
and optional `trust_device`. For an authenticated step-up challenge, retain
the `access_token_v2` cookie instead of the pending-login cookie.

If the session of such a challenge has been revoked or has expired, the answer is
`401` and the client must sign in again, also when it asks for a new e-mail code.
A wrong code stays `400`.

### CSRF bootstrap

```http
GET /api/v1/auth/csrf-cookie
```

For cookie-authenticated state-changing requests, send the CSRF value from
the browser-readable `csrf_token` cookie in the header required by the client
contract. Do not log or persist cookie values.

## Registration

```http
POST /api/v1/auth/register
Content-Type: application/json

# pragma: allowlist nextline secret -- documentation-only placeholder; never use as a credential
{"email":"new@example.com","password":"replace-me","full_name":"Jane Smith"}
```

Registration does not establish an authenticated session; call the login
endpoint separately. An address that already has an account gets the same
success response, so registration does not reveal which accounts exist.

A new password must have at least 12 characters, including an uppercase
letter, a lowercase letter, a digit and a special character. The server also
rejects common passwords (zxcvbn score) and, when the breach check is enabled,
passwords found in known breaches. The web client checks the length and the
character classes before it submits (and shows an advisory strength meter);
only the server enforces the strength and breach checks.

Registration, `POST /api/v1/password/reset` and
`POST /api/v1/users/me/password` report rejections as follows:

- `422`: request validation. Each `detail` item names the rejected input in
  `loc`, for example `["body", "email"]`, and keeps `type`, `msg` and, where
  present, `ctx`; `POST /api/v1/password/reset` and `POST /api/v1/password/forgot` keep only
  `loc`, `msg` and `type`. No 422 echoes the submitted `input`. Email addresses on
  special-use domains (`.test`, `.local`, `.localhost`, `.invalid`, `.onion`,
  `.arpa`) are rejected here.
- `400`: a problem document whose `detail` is the localized reason. An invalid,
  inactive or used invite code adds `"code": "invalid_invite"`. A new password
  that the password policy or breach check rejects adds
  `"code": "password_rejected"` and a `reason` naming the rule:
  `password_too_short`, `password_too_long`, `password_missing_classes`,
  `password_too_weak`, `password_breached` or `password_check_unavailable`.
  Clients localize `reason` and fall back to `detail` for a reason they do not
  know. A rejected reset or change password has a `detail` such as
  `Bad request: <reason>`.
- `429`: rate limited; see [Errors](#errors).

## Events and attendance

```http
GET /api/v1/events?limit=20&cursor=<cursor>
Cookie: access_token_v2=<cookie value>
```

```http
POST /api/v1/events/attendance
Content-Type: application/json
Cookie: access_token_v2=<cookie value>

{"event_id":"00000000-0000-0000-0000-000000000000"}
```

A registered attendee reads their own check-in ticket: a rotating QR token and
a stable manual-entry code. The response is `private, no-store`; anyone who is
not registered for the event receives `404`.

```http
GET /api/v1/events/00000000-0000-0000-0000-000000000000/ticket
Cookie: access_token_v2=<cookie value>
```

Cancel attendance with `DELETE /api/v1/events/attendance` using the request
shape documented by OpenAPI. Event uploads use the explicit
`/api/v1/events/{event_id}/upload_file` and
`/api/v1/events/upload_image` operations.

## Notifications

```http
GET /api/v1/notifications?limit=20&cursor=<cursor>
Cookie: access_token_v2=<cookie value>
```

Mark one notification with
`PATCH /api/v1/notifications/{notif_id}/read`, or all notifications with
`POST /api/v1/notifications/read-all`. The exact response and request models
are defined in OpenAPI; do not assume every collection uses the same cursor
fields.

## WebSocket ticket

```http
POST /ws/ticket
Cookie: access_token_v2=<cookie value>
```

The response is `201 Created` with a short-lived, single-use `ticket` and
`expires_in`. On the same Caddy origin, connect to
`/ws/chat?ticket=<ticket>` before the ticket expires. Caddy forwards the
upgrade to ws-hub at `/ws`. Use `/ws?ticket=<ticket>` only when connecting
directly to the ws-hub listener.

The ticket is preferred over placing a JWT in a WebSocket query parameter or
protocol header.

## Errors

Request validation errors use HTTP `422` with a list in the JSON `detail` field.
Handled HTTP and domain errors can use `application/problem+json` with a
human-readable `detail` string and additional metadata. Handle the status codes
declared for each operation in OpenAPI, including `401` for missing or invalid
authentication. On HTTP `429`, honor `Retry-After` when the header is present.
