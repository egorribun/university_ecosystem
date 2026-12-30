# ADR-064: Removal of semantic search

## Status

Accepted (owner decision, 2026-12-26). It amends ADR-046: the retained
`vector_chunks` table is no longer kept. [ADR-066](ADR-066-search-in-postgresql.md)
replaces the Elasticsearch search it left in place.

## Date

2026-12-26

## Context

`GET /api/v1/news/search/semantic` and `GET /api/v1/events/search/semantic`
ranked news and events by vector similarity. The site never called them. To feed
them, the outbox worker sent the text of every new or edited news item and event
to a third-party embedding API, the chart carried egress rules for that endpoint,
and the backend carried its own client, settings and rate limit.

## Decision

Semantic search is removed completely.

- Both routes, the vector service, the embedding event handlers, the
  `SEMANTIC_SEARCH_ENABLED`, `EMBEDDING_*` and `RATE_LIMIT_GRAPHQL` settings and
  the chart egress rule for the embedding API are deleted.
- The `pgvector` Python package leaves the runtime dependencies. It stays a
  development dependency: the migration tests import the reviewed baseline
  models, which use it.
- Revision `202612260001` drops the `embedding` column, and with it the index, of
  `events` and `news`, and the table `vector_chunks`, which nothing read or wrote.
  The embeddings were derived from text that stays where it was. The same
  revision drops `user_profiles.cover_url`: profile covers can no longer be
  uploaded and the site never showed them. Its downgrade recreates the columns,
  the table and the indexes, empty; dropped values come back only from a backup.
- Ordinary search stays: `GET /api/v1/search` on Elasticsearch and the full-text
  search of the events list on PostgreSQL. The events list no longer blends a
  vector score into its rank.

## Consequences

- No news or event text leaves the deployment for embeddings.
- The PostgreSQL image stays `pgvector/pgvector` and the baseline revision keeps
  `CREATE EXTENSION vector`: the released baseline creates vector columns and is
  never edited.
- This is not a rolling upgrade. Instances of the previous version read the
  dropped columns and fail on every request that loads a user, a news item or an
  event; a new instance refuses to start before the migration. Stop all
  instances, migrate, then start the new version.
- Cover files uploaded earlier stay in storage under `covers/`: no reference to
  them remains.
- `compliance_service.py` is changed only by the owner. Until then the model
  keeps `cover_url` as a constant `None`, and
  `cleanup_anonymized_profile_media` accepts it.

Status note (2026-12-30): `cover_url` has since been removed from
`app/models/users.py`, `app/services/user/compliance_service.py`, and
`UserMediaService.cleanup_anonymized_profile_media` (which now accepts only
`avatar_url`).
