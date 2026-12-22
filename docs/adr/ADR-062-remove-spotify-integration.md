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
- Revision `202612220001` drops `spotify_integrations`. Stored access and refresh
  tokens, profile names and last played tracks are lost. Its downgrade recreates
  the table empty, so that an earlier release starts again.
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

- Application instances of an earlier release must be stopped before the upgrade:
  they join the dropped table whenever they load a user.
- A frontend of an earlier release that is still open gets HTTP 404 from the
  removed routes; nothing else it calls changes.
- Operators delete the unused secrets after checking that no TOTP enrollment
  depends on the old token key ([deployment guide](../DEPLOY.en.md)).
- Users who want the integration back have no migration path: it would be a new
  feature.
- The Content-Security-Policy still allows the two Spotify origins. The files
  that hold them are bound by Semgrep dispositions, so they change together with
  the next rebinding of those dispositions.
- The user schema still declares three `spotify_*` fields that always carry
  their defaults, so the shape of v1 user responses does not change.
