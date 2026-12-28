# ADR-012: Centralized Logging with Grafana Loki + Fluent Bit

## Status
Accepted (2026-03-26)

Amended 2026-12-27: the Fluent Bit ConfigMap under `k8s/logging/` was removed,
because no chart, script or workflow applied it. The Kubernetes collector
described below is no longer part of this repository; Docker Compose keeps
Grafana Alloy.

## Context
All services produce JSON-structured logs (backend: structlog with the standard-library `json` codec in `app/core/json_codec.py`, Go services: slog, frontend: Node 24 SSR via `frontend/scripts/server-prod.mjs` + `server-request-log.mjs` behind Caddy, emitting structured JSON request logs). Logs are currently only available via `kubectl logs`, making cross-service debugging time-consuming. PII redaction is already enforced at the application layer.

## Decision
Adopt **Grafana Loki** as the log aggregation backend with **Fluent Bit** as the Kubernetes DaemonSet-based log collector and **Grafana Alloy** as the Docker Compose collector.

### Why Loki + Fluent Bit
- **Loki**: Label-based indexing (not full-text) — 10x cheaper storage than Elasticsearch for our volume
- **Fluent Bit**: Lightweight (C-based, ~5 MB memory per node), native K8s metadata enrichment, direct Loki output plugin
- **Grafana Alloy**: Grafana's supported collector for Docker discovery and Loki forwarding; it replaces Promtail, which reached end-of-life on 2026-03-02
- **Grafana**: Already deployed for Prometheus dashboards — unified observability plane

### Architecture
```
Pod stdout → kubelet → /var/log/containers/*.log → Fluent Bit DaemonSet → Loki → Grafana
Docker stdout → Docker API → Grafana Alloy → Loki → Grafana
```

### Log Format
All services already emit JSON. Fluent Bit uses the `kubernetes` filter to enrich with pod/namespace/container labels. No application-side changes needed.

### Label Strategy
- `namespace`: `university-ecosystem`
- `app`: extracted from `app.kubernetes.io/name` pod label
- `component`: extracted from `app.kubernetes.io/component` pod label
- `level`: extracted from JSON `level` field (INFO, WARNING, ERROR)

### Retention
- **Hot**: 7 days (Loki default)
- **Cold**: 30 days (S3/MinIO backend, compressed)
- PII-redacted at application layer — safe for 30-day retention

### Sampling
No log sampling — all logs forwarded. Volume is manageable (~50 GB/day uncompressed at production scale). Loki's label-based indexing handles this without full-text indexing overhead.

### Database error text

Both SQLAlchemy engines of the application and the Web Push engine set `hide_parameters=True`. PostgreSQL and asyncpg also quote values in their own messages (`DETAIL:  Key (...)=(...)`, a value that cannot be converted). `app/core/database_error_privacy.py` removes them where error text leaves the process or is stored; the exception itself is unchanged.

Where the exception object is at hand (exception fields of log records, stored error texts), a database error is described by its class, SQLSTATE, constraint, table and column; its message is never read. The fields of wrapped and grouped database errors are kept, and an error without SQLSTATE is also named by the kind of its failure, taken from the exception classes and errno. A database can write a stored value anywhere in its message, quoted or not, so text keeps no part of it either: inside an SQLAlchemy, psycopg or asyncpg error it is cut after the class, and other text at the `DETAIL:`/`CONTEXT:` heading, a localized heading or the known value prefixes. Nothing after the cut is written, the SQL statement that SQLAlchemy appends included. A Sentry event of a captured database error carries its fields in `extra.database_error`.

The exits are:

- log records of the root handlers and of the handlers that uvicorn and gunicorn install for `uvicorn`, `uvicorn.error`, `uvicorn.access` and `gunicorn.error`, also when installed after `configure_logging()`;
- OpenTelemetry log records, and exported spans (status description, event and span attributes) through `app/core/otel_span_privacy.py`, which takes the whole status of a PostgreSQL or SQLite span as a database message;
- Sentry events and transactions;
- the error text stored in outbox rows, both dead letter tables and the in-memory event dead letter queue.

A log call that passes only the text of an error shows its class, so a `database_error` field with those fields is added to every line of a structlog or standard logger that is written while a database error is being handled, and to the attributes of the record that the OpenTelemetry log export sends. A caller's own `database_error` stays. Sentry events of log calls without `exc_info` do not carry the field. The pool invalidation, pool checkout and outbox failure lines carry the field outside such a handler too. The lines with a fixed schema (request failure, deferred outbox event and handshake diagnostics) never carry it. Spans carry it as `db.error`, and as their status description, only when OpenTelemetry export is configured and only on the statement span of an instrumented SQLAlchemy engine and on the `connect` span of a failed connect.

Limits: a bare driver message handed to a log call as a string, without the class that SQLAlchemy puts before it, is cut only at the headings and value prefixes, so a value that a `RAISE` of a database function writes there stays. Rows stored before this rule keep their text; [DEPLOY.en.md](../DEPLOY.en.md#upgrading-clear-old-stored-error-texts) describes the one-off clean-up.

### Panics in the Go services

A recovered panic of a gateway handler or of a file-processor GraphQL resolver is logged without anything the request carried: no header, cookie, query value or body, and not the words of the panic value, only its type (the message for a Go runtime fault) and the stack, with the method and route pattern in the gateway. A response that had begun is broken off, so that it cannot pass for a complete one. The gateway's Sentry events and trace spans leave the words of a panic out too. Those events keep only request headers that can hold no credential; the `Referer` loses its credentials and fragment, and its query is redacted like the request's own.

## Consequences
- Operators can query logs via Grafana LogQL alongside metrics and traces
- Cross-service request tracing via `request_id` field (already present in structured logs)
- No application code changes required — logging format is already compliant
- Requires: Loki deployment (Helm chart: `grafana/loki`), Fluent Bit DaemonSet
- Docker Compose uses the pinned Alloy image and persists read positions in the `alloy-data` volume

## Amendment 2026-12-26: file-processor GraphQL removed

The owner removed the GraphQL interface of the file-processor, so it has no
resolvers. The rule for recovered panics now concerns the gateway handlers.
