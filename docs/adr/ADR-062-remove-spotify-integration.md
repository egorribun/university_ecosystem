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
  empty table, which only the migration metadata owns
  (`app/core/db/retained_table_metadata.py`), until a later revision drops it. The
  downgrade changes nothing; erased rows come back only from a database backup.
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

- Instances of an earlier release keep working during a rolling update: the table
  they read still exists, and they see accounts as not connected. As with every
  revision, one that restarts after the upgrade refuses to start on the newer
  schema head. A request that was writing a row while it was deleted can fail once.
- An account connected through an earlier instance during the rollout stores a new
  row; operators delete it after the rollout
  ([deployment guide](../DEPLOY.en.md)).
- Deleted rows stay in the database files until vacuum reuses the space, and in
  WAL archives and backups until those expire.
- A frontend of an earlier release that is still open gets HTTP 404 from the
  removed routes; nothing else it calls changes.
- Operators delete the unused secrets after checking that no TOTP enrollment
  depends on the old token key ([deployment guide](../DEPLOY.en.md)).
- Users who want the integration back have no migration path: it would be a new
  feature.
- The Content-Security-Policy still allows the two Spotify origins. One of the files
  that hold them, `frontend/scripts/server-csp.mjs`, is bound by a Semgrep
  disposition, so the origins change together with the rebinding of that
  disposition.
- The user schema still declares three `spotify_*` fields that always carry
  their defaults, so the shape of v1 user responses does not change.
