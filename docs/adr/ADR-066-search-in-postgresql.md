# ADR-066: News and events are searched in PostgreSQL

## Status

Accepted (owner decision, 2026-12-27). It amends ADR-046, ADR-054 and ADR-064:
Elasticsearch leaves the project.

## Date

2026-12-28

## Context

`GET /api/v1/search` read two Elasticsearch indices that the outbox worker filled
from the domain events. The search of the events page used PostgreSQL full-text
search over the same rows. The server cost 2 GB of memory in the local stack, a
password, a secret, network rules and settings in every deployment, and its
indices had to be rebuilt by hand after a restore. The data set is small: the
news and events of one organization.

## Decision

News and events are searched in PostgreSQL only.

- `events.search_vector` is a generated column and the trigger `ue_search_vector`
  fills `news.search_vector`. Revision `202612270020` adds both and needs
  PostgreSQL 17.
- Russian and English word forms are found. Typos are not forgiven.
- Deleted and deactivated rows and rows of another tenant are not found: the
  search reads the live rows.
- The client, the indexer, the command `python -m app.cli search reindex`, the
  settings and secrets, the Compose service and volume, and the chart values and
  network rules of Elasticsearch are deleted.
- The chart value `networkPolicy.outboxWorkerHTTPSEgress` goes with them. Its
  documented use was an external Elasticsearch endpoint. The worker keeps public
  TCP/443, and private HTTPS endpoints belong in
  `networkPolicy.httpsEgress.privateCIDRs`.

## Consequences

- Nothing needs to be built or rebuilt after a deployment or a restore.
- Under row-level security no index helps a search, so each query reads the whole
  table. This is acceptable at the size of one organization and has to be measured
  again before the data grows by orders of magnitude.
- SQLite has no full-text search here: search runs against PostgreSQL.
- An old server, volume and secret entry are not deleted by the upgrade. The
  deployment guide says what the operator may delete.
