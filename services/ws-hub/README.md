# Hub transport message contract

The WebTransport adapter uses one client-opened bidirectional byte stream.
Each application message is one UTF-8 JSON object. Client objects are subject
to the same `join`/`leave` validation and authorization as WebSocket messages.
Optional JSON whitespace may separate objects; no newline or length prefix is
required. For example, both of these objects can share one stream write:

```json
{"type":"join","room_id":"room-1"}{"type":"leave","room_id":"room-1"}
```

Stream reads may split an object or combine several objects. The adapter
buffers incomplete objects and returns each complete object separately,
respecting braces inside strings and escaped quotes. Inbound objects are
bounded by `Session.SetReadLimit`; excessive inter-object whitespace is also
bounded. Malformed, non-object, truncated, or oversized input ends stream
message processing. Closing the session interrupts pending stream reads.

Outbound stream messages keep their existing raw JSON bytes. Clients must
likewise decode complete JSON objects rather than treating each stream read
as a message. Short writes are completed before the next object is written.
Each outbound fallback datagram contains one complete message and must satisfy
the pending write deadline. QUIC handles transport keep-alives.

This fixes message boundaries without introducing a new wire prefix or
delimiter. The first-party browser client currently uses WebSocket.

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
connection with WebSocket close code `1013` or WebTransport session close code
`1013`, with a retry reason. Clients can obtain a new ticket, reconnect, and
rejoin after admission recovers. An ordinary WebTransport close remains code
`0`. The admission decision reflects the final local connection-state check
before membership is published; a remote disconnect can occur afterward.

Upgrade tickets contain exactly `user_id:jti:expires_at_unix_seconds`. The
expiry is the authenticated session's immutable cutoff, not the ticket TTL or
a sliding cache timeout. Both transports retain it and refuse new action or outbound-frame
authorization at or after that cutoff. Legacy two-field tickets are rejected; deploy
the issuer and consumers together (unused tickets normally live for 15 seconds).

Inbound actions always check the dedicated security Redis. All outbound live,
replay and notification frames share the same final authorization boundary.
Successful delivery checks may be reused for at most one second per connection,
so broadcast volume does not cause one Redis request per frame. A missed Pub/Sub
notice leaves at most this bounded window before subsequent delivery must
revalidate. Idle sessions are also checked by a one-second timer, independently
of WebSocket pongs. Lookup failures fail closed and cannot be revived by another
pump. A terminated revocation subscription disconnects its active clients;
reconnect gaps are covered by the durable checks.

WebTransport retains read and write deadlines set before the peer opens its
first bidirectional stream. QUIC keep-alives do not extend session authority.

First-stream acceptance uses the earliest already-pending read/write deadline
or its ten-second acceptance cap. An expired pending deadline rejects before
transport I/O. Deadline setters remain serialized with an in-flight stream
accept: a setter invoked after acceptance starts waits for that operation and
does not shorten its captured context deadline. This adapter therefore does
not provide concurrent deadline-update interruption of an ongoing accept.

Session expiry is checked when a new action or outbound frame is authorized.
It does not retroactively cancel a transport write already authorized before
that cutoff: the existing ten-second write deadline also covers first-stream
acceptance, so such a frame may complete after session expiry. Write deadlines
are not clamped to the session cutoff; existing deadline-setter errors are
logged. Datagram fallback now refuses an expired write deadline or a failed
stream deadline application, while a valid fallback remains available.

## Room-join lookup contract

Only HTTP `403` and `404` from `/api/v1/chat/check-participant` are
authorization denials and may be cached alongside `200` allow responses. Every
other non-2xx response and transport error (including `401`, `429`, and `5xx`)
is a failed lookup: it is retried with jitter in the upper half of each backoff
step, counts toward the circuit breaker, and is never cached. A `401` response
logs an error and increments
`ws_hub_auth_failures_total{reason="backend_token_rejected"}`. On the backend,
requests carrying a valid internal token to that callback peek the chat
rate-limit bucket without consuming a slot.

## Oversized chat deliveries

Inbound client frames over 60 KB remain rejected with `message_too_large`.
Outbound sequenced chat messages over 60 KB are replaced with
`{"type":"replay_checkpoint","chat_id":...,"refresh_required":true}` in both
live delivery (`enqueueChatDelivery`) and replay (`deliverValidOfflineMessage`)
without disconnecting clients. Marshal failures still terminate delivery and
resynchronize the room. On the frontend, if a checkpoint arrives while an
initial history fetch (`data === undefined`) is still in flight, the active
`["messages", chatId]` invalidation is repeated after that fetch settles.

## Chat consumer recovery

After a NATS reconnect or a dropped consumer probe, the chat consumer resumes
with `StartSequence(lastChatSeq + 1)` when the stream incarnation is unchanged
and the gap has not been purged. Otherwise it falls back to `DeliverNew` and
disconnects clients with close code `1013` spread over a 5 s jitter window so
existing resume and refetch logic fills the gap. The startup
`chatStreamIncarnation` stays immutable, so a second reconnect does not
re-enable replay for an invalidated stream.

## Stalled socket eviction

Broadcast recipients use tracked asynchronous eviction: `evictionScheduled`
ensures at most one eviction per client, reserving close code `1013` and
cancelling work before unlocking. Room failure teardown
(`scheduleFailRoomClients` / `failRoomClientsList`) runs per-client fencing,
close, and unregister asynchronously in parallel so one stalled socket cannot
block `Hub.Run`, NATS delivery, or healthy room peers.

## Per-user connection limit

`WS_HUB_MAX_CONNECTIONS_PER_USER` (default `20`) caps concurrent connections
per user on each replica, enforced in `handleRegister` via `clientsByUserID`.
Refused connections increment
`ws_hub_auth_failures_total{reason="max_connections_per_user"}`, log a warning
without the user ID, and send close code `1008`
(`"max connections per user reached"`) before closing the connection and `Send`.
The frontend does not reset retry backoff on `onopen`, so immediate `1008`
closes stop after 10 retries (11 attempts); only a stable `heartbeat_pong` at
>= 30 s, or an account switch / online event without replay rejection, resets
the budget.
