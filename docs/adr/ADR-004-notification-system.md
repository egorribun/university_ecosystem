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
and other chats are kept. An administrator test or broadcast push has no
stored notification; its key is an HMAC of the topic, recipient and a digest
of its content, so different announcements all arrive and only a resend of the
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

### Repository Pattern
`NotificationRepository` provides:
- `get_for_user()` with unread filtering
- `count_unread()` for badge counts
- `mark_as_read()` batch operations
- `get_by_dedupe_key()` for duplicate detection

## Consequences
**Positive:**
- Decoupled delivery from creation
- Easy to add new channels
- Reliable tracking and retry logic

**Negative:**
- Additional complexity vs synchronous delivery
- Requires background worker infrastructure
