# ADR-064: Removal of semantic search

## Status

Accepted (owner decision, 2026-12-26). It amends ADR-046: of the retained
`vector_chunks` table, the `embedding` column and its index are no longer kept.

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
  `events`, `news` and `vector_chunks`. The values were derived from text that
  stays where it was. Its downgrade restores the empty columns and the indexes.
- Ordinary search stays: `GET /api/v1/search` on Elasticsearch and the full-text
  search of the events list on PostgreSQL. The events list no longer blends a
  vector score into its rank.

## Consequences

- No news or event text leaves the deployment for embeddings.
- The PostgreSQL image stays `pgvector/pgvector` and the baseline revision keeps
  `CREATE EXTENSION vector`: the released baseline creates vector columns and is
  never edited.
- Instances of the previous version read the dropped columns. They fail on news
  and event requests between the migration and their replacement.
- The `vector_chunks` table and its other columns stay as ADR-046 keeps them.
