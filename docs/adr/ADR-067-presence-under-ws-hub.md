# ADR-067: Presence is recorded by ws-hub

## Status

Accepted (owner decision 168, 2026-12-27).

## Date

2026-12-27

## Context

All `/ws/chat` traffic goes to `services/ws-hub`, which recorded nobody as
connected. The REST presence fields were built from the sockets of the Python
process, which has none, and live `presence` frames were sent only by the Python
endpoint. Everybody was shown as offline.

## Decision

The frame and field contracts stay. So does the audience: everybody who shares a
chat with the person, without the person, at most 500.

- **Record.** Each hub process keeps one entry per connected person in the cache
  Redis it shares with the backend (`contracts/redis-keys.md`). The entry expires
  after three keepalive pings (90 s) unless a ping renews it, so several devices
  and replicas count correctly and a dead hub leaves nobody online for long. A
  reaper in every hub reports people whose entries all expired.
- **Report.** The hub sends changes in batches to
  `POST /api/v1/chat/presence-changes`, guarded by the internal token.
- **Decision stays in the backend.** It touches `last_seen_at` of the sessions,
  reads the record for `active`, resolves all audiences in one query and signs
  one event per person. A new connection is always announced; a closed one only
  when it was the last.
- **Fan-out.** The event goes over core NATS subject `ws_hub.presence`, signed
  like `ws_hub.control`; every replica delivers the frame to its own sockets
  after the usual session check.

`ws_hub.control` was not reused: it carries access revocations, and a restart
reconnects everybody at once. In one subscription queue that burst could delay
a revocation or push it past the client's pending limit.

## Consequences

- Presence is advisory. Without Redis everybody reads as offline and chat keeps
  working. A lost report or event is not repeated; the next read of the REST
  fields corrects the screen. The messenger rereads the chat list every 60
  seconds while its tab is visible.
- With several backend replicas two reports can overtake each other. Each event
  carries, as `last_seen`, the Redis time of the record read it was built from,
  taken in one transaction with the read; ws-hub drops an event that is up to a
  minute older than one it has already sent for the same person.
- A socket whose send queue is half full skips presence frames, so that they
  cannot evict a slow chat client.
- A clean hub shutdown removes its entries. After a crash, people stay online
  until their entries expire.
- The Python `/ws/chat` endpoint and its presence code were removed on
  2026-12-28. Development needs ws-hub too: `start-docker` brings it up, and the
  Vite dev server sends `/ws/chat` to it on `127.0.0.1:8083`.
