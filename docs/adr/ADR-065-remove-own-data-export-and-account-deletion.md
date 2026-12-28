# ADR-065: Removal of self-service data export and account deletion

## Status

Accepted (owner decision).

## Date

2026-12-27

## Context

`POST /api/v1/users/me/export` answered with a JSON copy of the caller's account
data, and `POST /api/v1/users/me/delete` anonymised the caller's own account.
Both asked for a fresh MFA verification. The site called neither of them, so a
person could reach them only with a request written by hand.

## Decision

Both operations are removed without a replacement.

- The two routes are deleted, and with them what only they used: the service
  methods, the export queries of the user repository, the request and response
  models, the confirmation error text and the audit events `users.data_export`
  and `users.delete`. Part of this lives in the protected
  `compliance_service.py`, which only the owner changes.
- What an administrator can do with accounts does not change.
  `DELETE /api/v1/users/{id}` still anonymises an account, ends its sessions,
  erases the same personal records and removes the avatar.
- No stored data loses its use: no table, column, bucket or setting belonged
  only to the two operations. The export built its answer in memory and wrote no
  file.
- The data access log keeps the `export` and `delete` events written before,
  until retention removes them, and the audit page can still filter by them.

## Consequences

- The product has no way for a person to get a copy of their data or to delete
  their account. An administrator deletes an account on request. There is no
  built-in tool that produces the copy, so whoever operates the service has to
  answer such a request outside the product.
- Both routes were marked deprecated one release earlier, which the OpenAPI
  compatibility check requires for a removal. The removal is a one-time
  exception to the v1 compatibility policy, recorded in
  [API versioning](../api_versioning.md).
