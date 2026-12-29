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
and other chats are kept. An administrator test push has no
stored notification; its key is an HMAC of the topic, recipient and a digest
of its content, so different messages all arrive and only a resend of the
same one replaces it.
A stored push has a TTL of one hour: the push service drops it after that, so
it reaches a device that was offline for at most that long.

### Showing a push on the device
Before showing a personal push, the service worker asks `/api/v1/users/me`. It
shows the message only to its recipient and nothing when another account is
signed in. When the server answers 401 or 403 (the sign-in has ended) or cannot
be reached, it shows a neutral notice without the title, text or sender; a new
neutral notice takes the place of the previous one without alerting again. After
an ended sign-in a click leads to the sign-in page and then to the named
section, or to the start page if the address could name a chat or a person. A
normal sign-out removes the subscription, so nothing is sent afterwards.

### Language of a push
The account keeps its language in `users.notification_language` (`ru` or `en`,
checked by the database). The first sign-in that names one stores it, and the
language switch in the settings changes it through `PUT /users/me`; a later
sign-in does not. The switch is sent in the background a moment after the last
choice, so that a quick series saves once: offline it goes out when the
connection returns, as long as the tab stays open, and a failure is not shown.
Erasing an account clears the value.

A push is written in the stored language. An account without one is judged by
its sign-ins: the sign-in that registered the browser
(`active_sessions.accept_language` of `push_subscriptions.session_id`), else the
account's newest sign-in that named Russian or English. Those rows are purged
once their access token has expired, which is why the account keeps its own.
Where nothing is known, the stored Russian text is sent, and a test push keeps
the administrator's language. The lookup reads a whole delivery batch at once,
and only when the text also exists in another language. `users` is under
row-level security, so a job outside a request reads it inside a tenant scope.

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
registers the browser again after every sign-in that still finds its
subscription and shows push as on only while the server has accepted it.

### Device limit and delivery queue
An account keeps push on at most ten devices. Registering one more deletes, in
the same transaction and under the account lock, the device that has not
registered or received anything for the longest time. The replaced device
learns it from `GET /push/topics`, which lists a digest of every registered
endpoint of the account (never from a stored copy), and then shows push as
off. Switching it on there makes a new browser subscription, so a device that
was dropped because its push service no longer knows the endpoint recovers too.

Push events have their own outbox loop. A batch waits for the slowest provider,
so it must never hold back the other events, sign-in code mail among them.

## Consequences
**Positive:**
- Decoupled delivery from creation
- Easy to add new channels
- Reliable tracking and retry logic

**Negative:**
- Additional complexity vs synchronous delivery
- Requires background worker infrastructure

## Status note (2026-12-29)

The historical design above is retained as context. In the current codebase:

- `NotificationQueueJob` is retired and is no longer defined in
  `app/models/notifications.py`; durable delivery runs through the transactional
  outbox and `NotificationDeliveryOnce`.
- The four `NotificationRepository` methods listed above (`get_for_user()`,
  `count_unread()`, `mark_as_read()`, and `get_by_dedupe_key()`) are superseded
  and have been removed from `app/repositories/notification_repository.py`.
