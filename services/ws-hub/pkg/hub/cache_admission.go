package hub

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/nats-io/nats.go"
	"github.com/university-ecosystem/ws-hub/pkg/config"
)

// authCacheResetRetryInterval paces retries while a reset or resubscription fails.
// Admission stays closed for the whole retry period.
const authCacheResetRetryInterval = time.Second

// defaultAuthCacheStartupResetTimeout bounds the first, synchronous reset. An L2
// Redis that the bootstrap kept although it was unreachable would otherwise hold
// SubscribeToNATS, and with it the listener bind, for as long as go-redis keeps
// dialing. The watcher's retries are not bounded: they run off the startup path.
const defaultAuthCacheStartupResetTimeout = 5 * time.Second

// Authorization-cache admission lifecycle.
//
// ws-hub keeps an authorization cache (L1 in process, L2 in shared Redis). Events
// that would have invalidated it while this replica was not subscribed are not
// replayed: the owner decision is NO replay. Instead, the replica treats its cache
// as unknown at startup, after every NATS (re)connect, and after the server drops
// the live cache-invalidation consumer while the connection stays up:
//
//  1. the live cache-invalidation consumer is (re)created with DeliverNew, so only
//     messages published after it exists are delivered;
//  2. the local and shared authorization cache is reset, dropping every generation;
//  3. only then does admission reopen.
//
// While the barrier is closed, WebSocket admission returns 503 before
// the one-time ticket is consumed, and readiness reports not ready.
//
// The seven-day CACHE_INVALIDATIONS retention is not part of this contract. Nothing
// is replayed from the stream on start or reconnect, so a shorter or longer
// retention changes nothing here. The only bounded replay left is the cache.revoke
// window, which is limited by the access-token lifetime.

// natsReconnects returns the live NATS reconnect count. Before a connection exists,
// or in tests without a connection, it reports zero.
func (h *Hub) natsReconnects() uint64 {
	if h.natsReconnectCount != nil {
		return h.natsReconnectCount(h.Nats)
	}
	if h.Nats == nil {
		return 0
	}
	return h.Nats.Stats().Reconnects
}

// AdmissionClosed reports whether WebSocket admission and readiness
// must fail closed. It is true while the revocation replay drains, while the
// authorization cache is unknown, while NATS is disconnected, and during the window
// between a reconnect and the reset that follows it. Live connection and reconnect
// checks close those windows without waiting for the watcher's next poll.
func (h *Hub) AdmissionClosed() bool {
	if h.stopped.Load() {
		return true
	}
	if h.RevocationCatchingUp() {
		return true
	}
	if !h.authCacheTracked.Load() {
		return false
	}
	if !h.natsConnectionUp() || h.authCacheAdmissionClosed.Load() || h.staleConsumers.Load() != 0 {
		return true
	}
	reconnects := h.natsReconnects()
	return reconnects != h.observedNATSReconnects.Load() ||
		reconnects != h.revocationDrainedReconnects.Load()
}

// resetAuthorizationCache resets the authorization cache when the configured client
// holds one. Hubs without a resettable client have no local or shared cache state to
// clear, so they report success.
func (h *Hub) resetAuthorizationCache(ctx context.Context) error {
	resetter, ok := h.authClient.(RoomAuthCacheResetter)
	if !ok {
		return nil
	}
	return resetter.ResetAuthorizationCache(ctx)
}

// completeAuthCacheReset closes the barrier, resets the cache, and reopens admission
// only when the reset succeeded. A failed reset leaves admission closed.
func (h *Hub) completeAuthCacheReset(ctx context.Context) error {
	h.authCacheAdmissionClosed.Store(true)
	if err := h.resetAuthorizationCache(ctx); err != nil {
		return err
	}
	h.authCacheAdmissionClosed.Store(false)
	return nil
}

// closeAndObserveNATSSession closes admission and then records the reconnect count it
// covers. The order is required: the barrier must already be closed when the new count
// becomes visible. Recording the count first leaves a window where live == observed and
// the closed flag is still false, so admission would read open with a pre-reconnect cache.
func (h *Hub) closeAndObserveNATSSession(live uint64) {
	h.authCacheAdmissionClosed.Store(true)
	if h.reconnectTransitionHook != nil {
		h.reconnectTransitionHook()
	}
	h.observedNATSReconnects.Store(live)
}

// startAuthCacheAdmission starts the admission lifecycle. The first reset runs
// synchronously, after the live invalidation consumer exists and before SubscribeToNATS
// returns, so a healthy startup serves its first client with a reset cache. If that
// first attempt fails or outlasts its timeout, the watcher retries and admission
// stays closed.
func (h *Hub) startAuthCacheAdmission(appCtx context.Context) {
	h.closeAndObserveNATSSession(h.natsReconnects())
	// Tracking turns on only after the barrier is closed, so no window opens where
	// the session is tracked but admission still reads open.
	h.authCacheTracked.Store(true)
	firstResetDone := false
	startupCtx, cancelStartup := context.WithTimeout(appCtx, h.authCacheStartupResetTimeoutOrDefault())
	err := h.completeAuthCacheReset(startupCtx)
	cancelStartup()
	if err != nil {
		h.Logger.WarnContext(appCtx, "Authorization cache reset failed at startup; WebSocket admission closed until it succeeds",
			"err", err)
	} else {
		firstResetDone = true
		h.Logger.InfoContext(appCtx, "Authorization cache reset at startup; WebSocket admission enabled")
	}
	h.startAdmissionWatcher(appCtx, func(watchCtx context.Context) {
		h.runAuthCacheAdmission(watchCtx, firstResetDone)
	})
}

func (h *Hub) authCacheStartupResetTimeoutOrDefault() time.Duration {
	if h.authCacheStartupResetTimeout <= 0 {
		return defaultAuthCacheStartupResetTimeout
	}
	return h.authCacheStartupResetTimeout
}

// runAuthCacheAdmission drives reconnect detection, resubscription and reset until the
// context ends or the hub stops. It only ever opens admission after a successful reset.
//
// An ephemeral JetStream consumer is deleted by the server when the replica loses
// interest for longer than its inactivity threshold, and the live subscription does
// not notice. After every reconnect the loop therefore recreates every consumer the
// hub owns, and between reconnects it probes them on consumerProbeInterval. A lost
// consumer keeps admission and readiness closed until its replacement is live. A
// lost cache-invalidation consumer also keeps them closed until the authorization
// cache is reset, because nothing published during its absence is delivered again.
func (h *Hub) runAuthCacheAdmission(ctx context.Context, resetDone bool) {
	pending := uint32(0)
	needReset := !resetDone
	pollInterval := h.revocationWatchdogInterval
	if pollInterval <= 0 {
		pollInterval = time.Second
	}
	probeInterval := h.consumerProbeInterval
	if probeInterval <= 0 {
		probeInterval = defaultConsumerProbeInterval
	}
	lastProbe := time.Now()
	timer := time.NewTimer(pollInterval)
	defer timer.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-timer.C:
		}
		if h.stopped.Load() {
			return
		}
		if live := h.natsReconnects(); live != h.observedNATSReconnects.Load() {
			h.closeAndObserveNATSSession(live)
			pending = h.markConsumersStale(h.recreatableConsumers())
			needReset = true
			h.Logger.WarnContext(ctx, "NATS reconnected; WebSocket admission closed until the authorization cache is reset")
		}
		if !h.natsConnectionUp() {
			h.authCacheAdmissionClosed.Store(true)
			needReset = true
			timer.Reset(revocationCatchUpPollInterval)
			continue
		}
		if pending == 0 && time.Since(lastProbe) >= probeInterval {
			lastProbe = time.Now()
			pending = h.probeAndMarkLostConsumers(ctx)
			h.closeForLostInvalidations(pending, &needReset)
		}
		if pending != 0 {
			remaining, err := h.resubscribeConsumers(ctx, pending)
			pending = remaining
			if err != nil {
				h.Logger.WarnContext(ctx, "Consumer resubscription failed; retrying", "err", err)
				timer.Reset(authCacheResetRetryInterval)
				continue
			}
		}
		if needReset {
			if err := h.completeAuthCacheReset(ctx); err != nil {
				h.Logger.WarnContext(ctx, "Authorization cache reset failed; retrying", "err", err)
				timer.Reset(authCacheResetRetryInterval)
				continue
			}
			needReset = false
			h.Logger.InfoContext(ctx, "Authorization cache reset after lost NATS events; WebSocket admission enabled")
		}
		timer.Reset(pollInterval)
	}
}

// resubscribeCacheInvalidation replaces the live invalidation consumer with a fresh
// one that starts at new messages. An ephemeral consumer can be removed while the
// replica is disconnected, so the old subscription is never trusted after a reconnect.
func (h *Hub) resubscribeCacheInvalidation(ctx context.Context) error {
	h.subsMu.Lock()
	previous := h.invalidationSub
	h.subsMu.Unlock()

	fresh, err := h.subscribeCacheInvalidation(ctx)
	if err != nil {
		return fmt.Errorf("resubscribe cache invalidation: %w", err)
	}

	h.subsMu.Lock()
	if h.stopped.Load() {
		h.subsMu.Unlock()
		if fresh != nil {
			if unsubErr := fresh.Unsubscribe(); unsubErr != nil && !errors.Is(unsubErr, nats.ErrBadSubscription) {
				h.Logger.WarnContext(ctx, "Could not unsubscribe a cache invalidation consumer opened during shutdown", "err", unsubErr)
			}
		}
		return errors.New("hub is stopping")
	}
	h.invalidationSub = fresh
	if previous != nil {
		h.subs = removeSubscription(h.subs, previous)
	}
	if fresh != nil {
		h.subs = append(h.subs, fresh)
	}
	h.subsMu.Unlock()

	if previous != nil {
		if unsubErr := previous.Unsubscribe(); unsubErr != nil && !errors.Is(unsubErr, nats.ErrBadSubscription) {
			h.Logger.WarnContext(ctx, "Could not unsubscribe the previous cache invalidation consumer", "err", unsubErr)
		}
	}
	return nil
}

// removeSubscription returns subs without target.
func removeSubscription(subs []*nats.Subscription, target *nats.Subscription) []*nats.Subscription {
	kept := subs[:0]
	for _, sub := range subs {
		if sub != target {
			kept = append(kept, sub)
		}
	}
	return kept
}

// resolveNATSConsumerSettings fills unset fields with the chart-matching defaults and
// validates the result. A value that is set but outside the contract is an error.
func resolveNATSConsumerSettings(settings config.NATSConsumerSettings) (config.NATSConsumerSettings, error) {
	defaults := config.DefaultNATSConsumerSettings()
	if settings.AckPolicy == "" {
		settings.AckPolicy = defaults.AckPolicy
	}
	if settings.AckWaitSeconds == 0 {
		settings.AckWaitSeconds = defaults.AckWaitSeconds
	}
	if settings.MaxDeliver == 0 {
		settings.MaxDeliver = defaults.MaxDeliver
	}
	if settings.InactiveThresholdSeconds == 0 {
		settings.InactiveThresholdSeconds = defaults.InactiveThresholdSeconds
	}
	if err := settings.Validate(); err != nil {
		return config.NATSConsumerSettings{}, err
	}
	return settings, nil
}

// closeForLostInvalidations closes admission and orders a cache reset when the
// invalidation consumer is among the lost ones. It closes before the replacement
// clears the stale mark, so admission never reads open between the two.
func (h *Hub) closeForLostInvalidations(lost uint32, needReset *bool) {
	if lost&uint32(consumerInvalidation) == 0 {
		return
	}
	h.authCacheAdmissionClosed.Store(true)
	*needReset = true
}
