# ADR-063: Login lockout keyed on email and client address

## Status

Accepted (owner decision, 2026-12-22). Supersedes
[ADR-056](ADR-056-account-lockout-keyed-on-email.md).

Note of 2026-12-27: the personal-data export that the text below mentions was
removed ([ADR-065](ADR-065-remove-own-data-export-and-account-deletion.md)).

## Date

2026-12-22

## Context

ADR-056 keyed the login lockout on the email alone. Anyone who knew an email
could lock its owner out: ten wrong passwords from one address denied a correct
password for an hour. The owner decided to key the lockout on the
(email, client address) pair and to add a softer, higher per-email threshold
across all addresses against distributed guessing.

## Decision

### Client source

The address comes only from the trusted-proxy resolver
(`resolve_client_ip` in `app/core/ratelimit/utils.py`); the lockout never reads
forwarding headers itself. The source that failures count against is:

- an IPv4 address as is, and an IPv4-mapped IPv6 address as that IPv4 address;
- an IPv6 address grouped by its `/64`, because a host is normally given a
  whole `/64` and can change addresses inside it for every request;
- the single source `unknown` when no IP address can be read, so such requests
  stay locked together instead of escaping the lockout.

### Two sets of rules

| Rules | Setting | Default | Counted |
|---|---|---|---|
| Source lock | `AUTH_LOCKOUT_THRESHOLDS` (`failures:seconds`) | `5:30,8:300,10:3600` | Failures of one (email, source) pair |
| Account delay | `AUTH_LOCKOUT_ACCOUNT_THRESHOLDS` (`failures:seconds`) | `20:10,40:30,80:60` | Failures of one email from all sources |

The source lock keeps the thresholds, durations and history window of ADR-056.

The account delay is measured from the newest failure of the email, from any
source. Each source adds at most as many failures to the account total as lock
it (never as many as the first account threshold), so one source alone can never
delay the account. With the defaults a source adds at most five, so the first
delay needs at least four sources, the 30-second delay eight and the 60-second
delay sixteen. Delays are limited to 300 seconds by configuration validation.

Under the source lock alone one source gets about 33 password checks a day (ten
in the first twelve minutes, then one an hour), and nothing limits the number of
sources. Once 80 failures are counted, every recorded failure starts a 60-second
delay and only the next guess decided after it gets an answer about the password,
so all sources together get about one guess a minute, about 1,500 a day. Ten to
sixty seconds is short enough for an owner to wait.

### Answers

Both rule sets reject with the same HTTP 423, problem detail and `Retry-After`
for known and unknown emails. As before, a locked login is rejected before the
password is verified, and a verified login re-reads the lockout before it
succeeds.

Guesses that pass the first check together are decided one at a time under the
per-email lock. A wrong password that finds a lock already active records nothing
and is answered by the same code as a correct password that finds it: the same
status, body and `Retry-After` (the remaining time of that lock), the same audit
event and metric and no e-mail. Only guesses decided while no lock is active
therefore say anything about the password, and sending them in parallel yields
no more such answers than sending them one by one.

An outdated password hash is upgraded only after a login is accepted, so a locked
login neither computes a new hash nor writes the account.

Nothing is added while a lock is active, so a burst neither extends the lock nor
grows the history. With the defaults an attack leaves at most about 1,500 rows
for one email in the 24-hour window, which bounds the query that sums them. That
query finds them through an index on the email.

### Successful login

A successful login deletes only the failures of its own (email, source) pair.
Deleting everything would hand someone who is guessing from elsewhere a fresh
set of attempts each time the owner signed in. Failures of other sources stay,
count towards the account delay and expire with the history window.

### Known devices

A device that has signed in to an account does not wait for the account delay.
The source lock applies to it as to any other, and the password is checked as
always. The mark does not skip MFA; the trusted-device cookie is separate.

- **Mark.** The cookie `known_device` holds 32 random bytes. It is `HttpOnly`,
  `Secure` and `SameSite` like the other cookies, and lasts 90 days. It is issued
  only after a complete sign-in, after the second factor when one is required,
  and replaced at every sign-in, so an earlier copy is worth nothing. No new key
  is needed.
- **What is stored.** `known_login_devices` holds, per mark, the SHA-256 of the
  tenant, account and token, the account's security epoch, the wrong passwords
  presented with it, and its issue and expiry times. No token, address or user
  agent. Expired marks are deleted by the daily privacy cleanup; all marks of an
  account go when it is anonymised or deleted. The personal-data export does not
  list them, as it does not list trusted devices.
- **Stolen mark.** A mark presented with ten wrong passwords is deleted. Its
  thief gets, while the account is delayed, at most ten guesses that do not wait,
  each still under the source lock, and needs the password to sign in.
- **End of a mark.** The account's security epoch advancing (password change or
  reset, e-mail change, MFA change, anonymisation), a session revoked from the
  session list or by the fingerprint check, and the account's deletion retire
  every mark. Signing out keeps the mark, as it keeps the trusted device.
- **Limit.** An account keeps five marks; a sixth drops the oldest. Sign-ins of
  one account take turns on its row lock, so parallel ones cannot exceed it.
- **One browser, one mark.** On a shared computer the second account's sign-in
  replaces the first account's mark; the first owner then waits there as from a
  new device. When that first owner signs in again, the browser presents the
  other account's mark, so the sign-in adds a mark instead of replacing one;
  five such sign-ins push out the owner's other devices, which then wait during
  an attack. Accounts never share one secret.
- **Two tabs.** Requests sent with the old mark before the new one arrives both
  sign in. During an attack a request that still carries a replaced mark waits;
  sending it again, now with the new mark, does not.
- **No oracle.** A mark of another account, or an expired, deleted, altered or
  oversized one, is answered exactly as no mark: every attempt, for known and
  unknown emails, runs the same one query. A failed sign-in neither sets nor
  clears the cookie, and no response says that the delay was skipped.
- **Dependencies.** The check uses PostgreSQL only. If a new mark cannot be
  stored, the sign-in succeeds without one.

### E-mail to the owner

A verified address is told when a failure starts a lock or a delay, at most once
per account in 24 hours, whatever the number of addresses or application
instances. One message a day is enough to prompt a password change; without the
limit a single address could cause 29 messages a day. The first lock of a period
always sends. The limit is a marker row in the lockout history (`ip_address` set
to `owner-alert`), written under the per-email lock and removed again if the
message cannot be queued. A broker outage is logged and does not change the
login's answer; the next failure that starts a lock tries again. The message is
written in the owner's language, chosen as for a push
([ADR-004](ADR-004-notification-system.md)) and Russian where unknown, never in
that of the attempt, which may not be the owner's. The mail worker finds it by
the address, so the login does no extra work and the queued job carries what the
previous release's worker accepts: API and workers can be replaced in either
order. No rule counts it and a successful login does not
delete it. A history window shorter than a day shortens the pause with it,
because the marker is pruned with the history.

### Storage

The history stays in PostgreSQL (`failed_login_attempts`), serialized per email
by an advisory transaction lock. The existing `ip_address` column now holds the
source; the history needs no migration. Revision `202612220003` adds the table
of known devices. The lockout does not use Redis, and no global
Redis rate limit is added. If the history cannot be read, login fails before the
password is verified.

### Stored addresses and retention

The client address (an IPv4 address or an IPv6 `/64`) is now stored with each
recorded failure, also for emails that are not registered. ADR-056 stored no
address. The pair lock needs it, and unregistered emails are recorded the same
way so that answers do not reveal which emails exist. The lockout needs a row for
one history window (`AUTH_LOCKOUT_HISTORY_MINUTES`, 24 hours by default):

- rows older than the window are pruned at the next attempt for the same email;
- the daily privacy cleanup deletes rows that belong to no account once they are
  older than the window, so addresses tried against unregistered emails are kept
  for about 48 hours at most;
- rows of registered accounts keep `FAILED_LOGIN_RETENTION_DAYS` (30) and are
  removed with the account.

### Rolling deployment

Earlier versions stored no address. The new version counts such rows against no
source; together they add at most five failures to the account total. A lock set
by an old instance is therefore not enforced by a new one, which gives each
source one fresh set of attempts, once. Old instances still key on the email and
count the rows of both versions, the e-mail marker included, so they keep the old
behaviour until replaced. They issue and read no mark, and a session they revoke
leaves the marks in place until they are replaced.

## Consequences and residual risk

- **A second attack in a day sends no second e-mail.** An attack within 24 hours
  of any notice is not announced, even when that notice came from the owner's own
  typos, so the owner may take it for their own mistake and hear nothing more
  that day. This is accepted: the e-mail only advises, the lockout limits guessing
  whether or not one is sent, and every lock start is written to the audit log
  (`auth.login.locked`). Without the limit, anyone could flood the owner's inbox,
  which also buries the warning.
- **The owner can still be slowed down on a new device.** Someone guessing from
  four or more sources can restart the delay each time it ends. The owner, on a
  device without a live mark (a new browser, cleared cookies, another account's
  sign-in in between), then receives 423 and may repeatedly lose the race for
  the next attempt while the attack lasts. Compared with ADR-056 this needs
  sustained traffic from several sources, and one delay ends at most 60 seconds
  after the last failure. Several sources are not hard to obtain (a single IPv6
  `/56` holds 256 `/64` networks).
- **People behind one address share a source.** Someone on the same campus NAT
  or `/64` as the owner can lock that owner on that network for up to an hour.
  Another network still works.
- **Distributed guessing is slowed, not stopped.** Password policy and MFA remain
  the protection of the account. Trying one password against many emails is not
  addressed by either rule set; the login rate limit per address applies.
- **A wrong `TRUSTED_PROXIES` value fails towards locking.** All clients then
  appear as the proxy and share one source, as under ADR-056. Staging and
  production refuse an empty list.
- **Response time can still tell some accounts apart.** An account whose hash
  predates an Argon2 parameter change is verified at its old cost until its next
  accepted login, unlike the check for an unknown email. While the message broker
  is down, a guess that is due an e-mail waits for publishing to fail (about five
  seconds) before the same answer. Both predate the decision.

## References

- [Lockout service](../../app/services/auth/lockout.py)
- [Known devices](../../app/services/auth/known_devices.py) and their
  [tests](../../tests/test_known_login_devices.py)
- [Credential validation](../../app/services/auth/credential_validator.py)
- [Settings and validation](../../app/core/config/mixins/rate_limit_settings.py)
- [Contract tests](../../tests/test_login_lockout_contract.py)
- [PostgreSQL concurrency tests](../../tests/integration/test_login_lockout_postgres.py)
- [Retention cleanup](../../app/services/privacy_cleanup.py)
- [ADR-053: MVP authentication](ADR-053-operator-scoped-mvp-authentication.md)
