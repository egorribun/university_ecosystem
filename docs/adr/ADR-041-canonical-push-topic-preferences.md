# ADR-041: Canonical Push Topic Preferences

## Status

Accepted

## Date

2026-09-25

## Context

Push delivery filters by five canonical topics (`news.published`,
`schedule.changed`, `events.published`, `chat.message.created`,
`system.release`). Two stores held topic state:

- `user_push_topics` (`UserPushTopic`): one row per user. The delivery filter
  `filter_user_ids_by_topic` already treated "no row" as the all-topics
  default and an explicit `[]` row as an opt-out of every topic.
- `push_subscriptions.topics`: a per-device copy. An empty list means
  "unrestricted, gated only by the user row" in `subscription_supports_topic`.

A review of the push account-boundary behavior on 2026-09-29 found that these
stores disagreed and leaked across accounts:

1. `POST /push/subscribe` looked an endpoint up without an owner filter and
   silently transferred it to the caller. With `topics` omitted it kept
   `existing.topics` through `resolve_topics`, so user B inherited user A's
   topic list on a shared browser.
2. `_refresh_user_topic_preferences` rewrote the user row as the union of the
   user's subscription topics after every subscribe and unsubscribe. An empty
   union **deleted** the row. An explicit opt-out saved through
   `PATCH /push/subscribe/topics` was therefore reverted to "all topics" by
   the next resubscribe or by removing the last device.
3. The frontend persisted subscriptions before `/users/me` confirmed the
   identity. Placeholder users (`ssr-stub`, the encrypted-cache `-1`) and
   profile-cache fallbacks produced implicit `topics: []` posts. Bundles
   already cached in browsers keep sending the server-returned `[]` for
   users on the default.

On 2026-09-25 the maintainer chose to make the per-user row canonical.

## Decision

`UserPushTopic` is the single source of truth for a user's topic preference:

| Row | Meaning |
| --- | --- |
| none | default: every allowed topic |
| `[]` | explicit opt-out of every topic |
| list | only the listed topics |

`push_subscriptions.topics` is a mirror of that preference (`[]` when there is
no row) and never an independent input.

`POST /push/subscribe` (`_bind_subscription_to_user` and
`resolve_subscription_topics_for_user`):

- binds the endpoint to the authenticated caller, including on the
  `IntegrityError` recovery path, and logs `push.subscribe.owner_changed`
  when the owner changes;
- with `topics` omitted **or** `[]`, mirrors the caller's canonical row
  without writing it. `[]` keeps this meaning for compatibility with cached
  bundles; it is not an opt-out on this endpoint;
- with a non-empty list (after normalization), performs an explicit
  preference update through `synchronize_user_topics`, mirrored to every
  subscription of the caller. A list that normalizes to nothing (only unknown
  topics) is treated as omitted;
- never reads or modifies the previous owner's row or other devices.

`PATCH /push/subscribe/topics` with `[]` is the only way to opt out of every
topic. `POST /push/unsubscribe` removes the device and never changes the
preference. `_refresh_user_topic_preferences` and `resolve_topics` are
removed. `GET /push/topics` returns `has_preferences` and `updated_at` so the
client can distinguish "default" from "opted out".

The frontend never sends topics implicitly and persists a subscription only
for an identity confirmed by the live auth store (no placeholders, no profile
cache). The backend remains the final authority when a request races an
account switch.

Browser notification permission is per browser, not per account. The
frontend therefore treats a browser endpoint and its local consent as owned
by the account that enabled push there (the `push:last_owner` marker):

- only that account's confirmed login re-binds the endpoint or recovers lost
  consent automatically;
- every sign-in that still finds the browser subscription registers it again,
  because the server deletes it when a session is ended for security
  ([ADR-004](ADR-004-notification-system.md)); until the server has accepted it,
  the settings switch shows push as off;
- another account on the same browser sees push as disabled and must enable
  it explicitly;
- a confirmed sign-out removes the browser subscription. The client first
  detaches the endpoint on the server (`POST /push/unsubscribe`) while the
  session is still valid, and revokes it in the browser if that fails. The push
  code is loaded on demand; when it cannot be loaded, or has not arrived after
  three seconds, the client does the same without it, and a sign-in by another
  account still revokes the subscription.
  The sign-out response's `Clear-Site-Data: "cache", "storage"` then
  unregisters the service worker with its subscription and erases the owner
  marker, the local consent and the topic mirror, so push is off after the next
  sign-in until the user switches it on again (amendment below);
- a sign-out the server does not confirm clears nothing: unless the browser had
  to revoke the endpoint, it and the owner marker stay, and only the same
  account's next confirmed login binds it again;
- a sign-in that merely ends (expiry) clears nothing either: the subscription
  stays, and the worker shows a neutral notice instead of the content
  ([ADR-004](ADR-004-notification-system.md));
- when a different account signs in on a browser whose marker names
  another account, the browser subscription is revoked, so an account whose
  session expired without logout stops receiving notifications there;
- a cached profile id is not proof of the session's account: the boot sync
  verifies it with `GET /users/me`, while login, MFA and refresh pass the
  account id from their authenticated responses;
- topic toggles stay disabled until there is an answer of the server, fetched
  now or kept from an earlier fetch. While the server cannot be reached, a list
  this browser only remembers is shown but cannot be changed, so neither it nor
  a placeholder selection is ever written over a stored opt-out. Topic changes
  save immediately with or without a push subscription, and toggling push on
  later never sends or overwrites topics implicitly (amendment below).

## Amendment 2026-12-26: a sign-out removes the browser subscription

This record used to say that a sign-out keeps the browser subscription and the
owner marker, so that the same account resumes push at its next login. The
logout response's `Clear-Site-Data` never allowed that. The maintainer decided
to keep the header and correct the record: a shared computer must not show the
notifications of the person who left. The price is that push has to be switched
on again after the next sign-in. The canonical topic preference lives on the
server and is not affected. Switching push on again needs no reload: the client
registers the service worker again when it finds the registration removed.

## Amendment 2026-12-29: topic preferences save without a push subscription

The owner decided that users may choose notification topics even when Web
Push is off, because `UserPushTopic` also governs in-app bell notifications.
`PATCH /push/subscribe/topics` now accepts an omitted or null `endpoint`,
persists the caller's canonical preference under the owner lock via
`synchronize_user_topics` (mirroring it to all of the caller's devices),
and returns `204 No Content`. Passing an `endpoint` keeps the existing
behavior, including `404` when the endpoint does not belong to the caller,
and `200` with `PushSubscriptionOut`. `[]` still opts out of every topic and
no row still means all topics. The frontend saves every topic toggle
immediately, removes the memory-only pending topic state, and never sends
topics when enabling push later.

## Consequences

- Browsers that enabled push before the owner marker existed keep their
  server binding and keep receiving notifications, but are not re-synced
  automatically until the user toggles push once.

- Delivery semantics are consistent across in-app and Web Push: an opt-out
  row also suppresses in-app notifications for those topics, because
  `filter_user_ids_by_topic` runs before notification rows are created.
- Opt-outs that the old refresh deleted cannot be restored; no history of
  them exists. Existing rows written by the refresh (a union of device topics)
  become the user's explicit preference.
- An explicit list posted on a first subscribe races only with the same
  user's concurrent request; the existing three-attempt `IntegrityError`
  retry handles the primary-key conflict on `user_push_topics`.
- No schema or OpenAPI change is required for the subscribe contract.

## Alternatives considered

- **POST `[]` as opt-out.** Rejected: bundles cached before this change send
  the server's `[]` for default users on every sync and would opt them out
  of every notification.
- **Store every allowed topic on subscriptions without a row.** Rejected:
  topics added later would not reach users on the default.
- **Reject transfers with 409.** Rejected: a browser endpoint legitimately
  moves between accounts on a shared device; the server must rebind it to the
  authenticated caller.

## References

- [ADR-017](ADR-017-domain-oriented-test-files.md)
- `app/services/push_topics.py` (`filter_user_ids_by_topic`,
  `subscription_supports_topic`, `resolve_subscription_topics_for_user`)
- `tests/test_push_subscription_ownership.py`
