# ADR-062: Removal of the Spotify integration

## Status

Accepted (owner decision, 2026-12-22). It supersedes the Spotify parts of
[ADR-013](ADR-013-secret-rotation.md) (token key), ADR-036 (default columns and
text bounds of `spotify_integrations`) and ADR-047 (album art as the only
third-party image).

## Date

2026-12-22

## Context

The application could connect a user's Spotify account, show the track that was
playing and list playlists. The feature was outside the study process the product
serves, it was the only third party that received user OAuth tokens, and it needed
its own encryption key, secrets, egress and third-party image origin.

## Decision

The integration is removed completely.

- The `/api/v1/spotify/*` routes, the model, the services, the settings and the
  Spotify-only encryption helpers are deleted. The settings section, the
  "now playing" card and their browser code are deleted.
- Revision `202612220001` deletes every row of `spotify_integrations`: access and
  refresh tokens, account ids, profile names and last played tracks. It leaves the
  empty table with a comment that records the erasure. Its downgrade only removes
  that comment; erased rows come back only from a database backup.
- Revision `202612220002` drops the empty table. Its downgrade recreates it, so
  that an earlier release starts again. Until this revision, account deletion
  removed the account's row from the table with a plain statement; that statement
  goes with the table.
- Browsers that stored the last played track under an earlier release still have
  it removed: the frontend purges that storage on start and on every account wipe.
- The `SPOTIFY_*` settings, secret files and chart values are no longer read.

One thing is kept on purpose. Earlier releases could encrypt TOTP enrollments with
a Spotify key or with the key derived from `SECRET_KEY` for Spotify
([ADR-013](ADR-013-secret-rotation.md)). Both stay usable for decryption only, as
non-active entries of the TOTP key ring, `scripts/derive_legacy_totp_key_entry.py`
still produces the derived entry, and the derived key is still refused as the
active TOTP key.

## Consequences

- Note of 2026-12-22: both revisions ship in one release, so that upgrade is not
  a rolling one. Every instance of a release that still had the integration stops
  before the migration runs, because it reads the table and fails once the table
  is gone ([deployment guide](../DEPLOY.en.md)). Rows such an instance wrote
  after the erase go with the table. The migration lint allows the drop for this
  one revision only ([ADR-047](ADR-047-risk-based-quality-policy.md)).
- Deleted rows stay in the database files until vacuum reuses the space, and in
  WAL archives and backups until those expire.
- A frontend of an earlier release that is still open gets HTTP 404 from the
  removed routes; nothing else it calls changes.
- Operators delete the unused secrets after checking that no TOTP enrollment
  depends on the old token key ([deployment guide](../DEPLOY.en.md)).
- Users who want the integration back have no migration path: it would be a new
  feature.
- Spotify was the only client that used HTTP/2, so the `http2` extra of `httpx`
  is gone and `h2`, `hpack` and `hyperframe` are no longer installed. The `h2`
  security floor stays in the constraints for the day the package returns.
- User responses no longer carry the three `spotify_*` fields; a v1 client treats a
  missing field as not connected. No served policy allows a Spotify origin.
