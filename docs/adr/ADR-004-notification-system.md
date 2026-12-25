# ADR-004: Notification System Architecture

## Status
Accepted

## Context
The platform needs a robust notification system to inform users about events, news, and other updates. Key requirements:
- Multi-channel delivery (in-app, Web Push)
- Deduplication to prevent spam
- Localization (Russian/English)
- Reliable delivery tracking

## Decision
We implement a notification system with the following components:

### Models
- **Notification**: Core entity with `dedupe_key` for preventing duplicates, `title`/`body` with `_en` variants
- **NotificationDelivery**: Tracks delivery attempts per channel with partitioned storage
- **NotificationQueueJob**: Background job queue for async processing
- **PushSubscription**: Web Push subscription storage

### API Flow
1. Notification created via service
2. Queue job enqueued for async delivery
3. Delivery service processes in background
4. Status tracked in NotificationDelivery

### Web Push replacement key
A push service keeps one undelivered message per `Topic` header (RFC 8030,
section 5.4), so the header is not the preference topic. For a stored
notification it is an HMAC of the topic, recipient, type and notification id:
only a retry of the same notification replaces it. Ordinary chat messages use
the chat link instead of the id, so those of one chat collapse, while replies
and other chats are kept. A push without a stored notification (test or
broadcast) is still replaced by the next one with the same topic.
A stored push has a TTL of one hour: the push service drops it after that, so
it reaches a device that was offline for at most that long.

### Repository Pattern
`NotificationRepository` provides:
- `get_for_user()` with unread filtering
- `count_unread()` for badge counts
- `mark_as_read()` batch operations
- `get_by_dedupe_key()` for duplicate detection

### Web Push and the end of a sign-in
Delivery needs only the stored subscription, so ending a session for security
deletes the subscription with it, in the same transaction.
`push_subscriptions.session_id` names the session that registered the browser.
It is not a foreign key: a session that merely expires changes nothing.

| Event | Subscriptions deleted |
| --- | --- |
| Password change, "end other sessions", confirmed email change, an MFA factor turned on or off | all of the account except that of the browser which asked |
| Password reset (also from the command line), email change or MFA reset by an administrator | all of the account |
| One session ended from the list or by the fingerprint check | the one of that session |

A subscription that names no session (stored before the column existed) is
deleted in each of these cases, because it may be on any browser. Signing out
works as before ([ADR-041](ADR-041-canonical-push-topic-preferences.md)), an
account lock ends no session, and deleting an account deletes its
subscriptions. A registration checks under the account lock that its session is
still active, so a revoked session cannot store a row afterwards. The web client
registers the browser again after every sign-in and shows push as on only while
the server has accepted it.

## Consequences
**Positive:**
- Decoupled delivery from creation
- Easy to add new channels
- Reliable tracking and retry logic

**Negative:**
- Additional complexity vs synchronous delivery
- Requires background worker infrastructure
