# WebSocket hub

## Redis start-up and recovery

Redis may start after the hub. The first ping to the L2 cache Redis and to the
revocation Redis is retried with exponential backoff (1 s to 8 s), jitter and a
fixed budget (20 s and 60 s), except when the server rejects the credentials,
which skips the waiting. An L2 Redis that is still down, or that rejects the
credentials for now (a rotation in progress), does not cost the hub its client:
`/health/ready` reports `"redis":"unhealthy"` until it answers or accepts the
credentials and then turns ready without a restart. A revocation Redis that
never answers, or rejects its credentials, fails the start and logs the reason
once (`Revocation Redis initialization failed`), so the orchestrator restarts
the process.
After start, command clients and the revocation Pub/Sub subscription reconnect
on their own; a notice published during the gap is covered by the durable
checks described under Session lifetime.

## Session lifetime

A room join refused because admission is temporarily unavailable closes the
connection with WebSocket close code `1013`, with a retry reason. Clients can
obtain a new ticket, reconnect, and rejoin after admission recovers. The
admission decision reflects the final local connection-state check before
membership is published; a remote disconnect can occur afterward.

Upgrade tickets contain exactly `user_id:jti:expires_at_unix_seconds`. The
expiry is the authenticated session's immutable cutoff, not the ticket TTL or
a sliding cache timeout. The connection retains it and refuses new action or
outbound-frame authorization at or after that cutoff. Legacy two-field tickets
are rejected; deploy the issuer and consumers together (unused tickets
normally live for 15 seconds).

Inbound actions always check the dedicated security Redis. All outbound live,
replay and notification frames share the same final authorization boundary.
Successful delivery checks may be reused for at most one second per connection,
so broadcast volume does not cause one Redis request per frame. A missed Pub/Sub
notice leaves at most this bounded window before subsequent delivery must
revalidate. Idle sessions are also checked by a one-second timer, independently
of WebSocket pongs. Lookup failures fail closed and cannot be revived by another
pump. A terminated revocation subscription disconnects its active clients;
reconnect gaps are covered by the durable checks.

Session expiry is checked when a new action or outbound frame is authorized.
It does not retroactively cancel a transport write already authorized before
that cutoff: under the existing ten-second write deadline such a frame may
complete after session expiry. Write deadlines are not clamped to the session
cutoff; existing deadline-setter errors are logged.
