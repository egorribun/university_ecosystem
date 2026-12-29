package hub

import (
	"cmp"
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"slices"
	"sync"
	"time"

	"github.com/gorilla/websocket"
	"github.com/nats-io/nats.go"
)

// defaultConsumerProbeInterval is how often the recovery loop verifies that the
// live JetStream consumers still exist on the server.
const defaultConsumerProbeInterval = 15 * time.Second

const (
	// recoveryDisconnectMaxJitter spreads forced reconnects when a stream gap
	// cannot be filled by resuming from the last delivered sequence.
	recoveryDisconnectMaxJitter = 5 * time.Second

	// recoveryDisconnectReason is sent with WebSocket close code 1013 when a
	// chat stream gap forces clients to reconnect and resynchronize.
	recoveryDisconnectReason = "chat stream resynchronization required"
)

var (
	// readRecoveryRand fills random bytes for recovery disconnect jitter.
	readRecoveryRand = rand.Read
	// recoveryDisconnectDelayFunc waits between scheduled client disconnects.
	recoveryDisconnectDelayFunc = func(ctx context.Context, d time.Duration) bool {
		if ctx.Err() != nil {
			return false
		}
		timer := time.NewTimer(max(d, 0))
		defer timer.Stop()
		select {
		case <-ctx.Done():
			return false
		case <-timer.C:
			return true
		}
	}
)

type scheduledClientDisconnect struct {
	client *Client
	delay  time.Duration
}

// consumerKind identifies one JetStream consumer the hub owns.
type consumerKind uint32

const (
	consumerChat consumerKind = 1 << iota // chat.* and notifications.* push consumers
	consumerInvalidation
	consumerRevocation
)

// consumerKinds lists the consumers in recreation order.
var consumerKinds = []consumerKind{consumerInvalidation, consumerRevocation, consumerChat}

func (k consumerKind) String() string {
	switch k {
	case consumerChat:
		return "chat and notification"
	case consumerInvalidation:
		return "cache invalidation"
	case consumerRevocation:
		return "room revocation"
	default:
		return "unknown"
	}
}

// recreatableConsumers is the set the hub can lose without losing its NATS
// connection. Chat and notification consumers are JetStream consumers only when
// JetStream delivery is enabled; Core NATS subscriptions are restored by the
// client library itself.
func (h *Hub) recreatableConsumers() uint32 {
	mask := uint32(consumerInvalidation | consumerRevocation)
	if h.enableJetStream {
		mask |= uint32(consumerChat)
	}
	return mask
}

// markConsumersStale closes admission for the given consumers until they are
// recreated, and returns the full pending set.
func (h *Hub) markConsumersStale(mask uint32) uint32 {
	for {
		current := h.staleConsumers.Load()
		if h.staleConsumers.CompareAndSwap(current, current|mask) {
			return current | mask
		}
	}
}

// clearConsumerStale reopens admission for one recreated consumer.
func (h *Hub) clearConsumerStale(kind consumerKind) {
	for {
		current := h.staleConsumers.Load()
		if h.staleConsumers.CompareAndSwap(current, current&^uint32(kind)) {
			return
		}
	}
}

// consumerLost reports whether err or an invalid subscription means the server no
// longer holds the consumer. A transient API error says nothing about the
// consumer, so it is not treated as a loss.
func consumerLost(sub *nats.Subscription, err error) bool {
	return !sub.IsValid() || errors.Is(err, nats.ErrConsumerNotFound) || errors.Is(err, nats.ErrBadSubscription)
}

// probeConsumers returns the live consumers the server no longer holds. An
// ephemeral consumer disappears when the replica loses interest for longer than
// its inactivity threshold, which a reconnect alone does not always reveal.
func (h *Hub) probeConsumers() uint32 {
	h.subsMu.Lock()
	live := map[consumerKind]*nats.Subscription{
		consumerInvalidation: h.invalidationSub,
		consumerRevocation:   h.revocationSub,
	}
	if h.enableJetStream {
		// One missing chat or notification consumer is enough to recreate both.
		live[consumerChat] = h.chatSub
	}
	notif := h.notifSub
	h.subsMu.Unlock()

	var lost uint32
	for kind, sub := range live {
		if sub == nil {
			continue
		}
		if _, err := revocationConsumerInfoFunc(sub); consumerLost(sub, err) {
			lost |= uint32(kind)
		}
	}
	if notif != nil && h.enableJetStream && lost&uint32(consumerChat) == 0 {
		if _, err := revocationConsumerInfoFunc(notif); consumerLost(notif, err) {
			lost |= uint32(consumerChat)
		}
	}
	return lost
}

// probeAndMarkLostConsumers probes the live consumers and, for any the server no
// longer holds, closes admission and returns the set to recreate (zero when all
// are present).
func (h *Hub) probeAndMarkLostConsumers(ctx context.Context) uint32 {
	lost := h.probeConsumers()
	if lost == 0 {
		return 0
	}
	h.Logger.WarnContext(ctx, "JetStream consumers were dropped by the server; recreating them", "consumers", lost)
	return h.markConsumersStale(lost)
}

// resubscribeConsumers recreates the consumers in pending, clearing each one's
// stale mark only after its replacement is live. It returns the consumers still
// pending and the first failure, so the caller retries exactly those.
func (h *Hub) resubscribeConsumers(ctx context.Context, pending uint32) (uint32, error) {
	for _, kind := range consumerKinds {
		if pending&uint32(kind) == 0 {
			continue
		}
		var err error
		switch kind {
		case consumerInvalidation:
			err = h.resubscribeCacheInvalidation(ctx)
		case consumerRevocation:
			err = h.resubscribeCacheRevocation(ctx)
		case consumerChat:
			err = h.resubscribeChatAndNotifications(ctx)
		}
		if err != nil {
			return pending, fmt.Errorf("recreate %s consumer: %w", kind, err)
		}
		pending &^= uint32(kind)
		h.clearConsumerStale(kind)
	}
	return pending, nil
}

// unsubscribeReplaced removes a replaced consumer; one the server already
// dropped reports a bad subscription, which is the expected case.
func (h *Hub) unsubscribeReplaced(ctx context.Context, sub *nats.Subscription, what string) {
	if sub == nil {
		return
	}
	if err := sub.Unsubscribe(); err != nil && !errors.Is(err, nats.ErrBadSubscription) {
		h.Logger.WarnContext(ctx, "Could not unsubscribe a replaced "+what+" consumer", "err", err)
	}
}

// resubscribeCacheRevocation replaces the cache.revoke consumer with one that
// replays the revocation window again, closes the admission barrier until that
// replay drains, and starts the watcher that reopens it.
func (h *Hub) resubscribeCacheRevocation(ctx context.Context) error {
	fresh, err := h.subscribeCacheRevocation(ctx)
	if err != nil {
		return fmt.Errorf("resubscribe room revocation: %w", err)
	}
	h.subsMu.Lock()
	if h.stopped.Load() {
		// subscribeCacheRevocation registered the consumer for drain; a consumer
		// opened during shutdown must not stay on that list.
		h.subs = removeSubscription(h.subs, fresh)
		h.subsMu.Unlock()
		h.unsubscribeReplaced(ctx, fresh, "room revocation")
		return errors.New("hub is stopping")
	}
	previous := h.revocationSub
	h.revocationSub = fresh
	if previous != nil {
		h.subs = removeSubscription(h.subs, previous)
	}
	h.subsMu.Unlock()

	// The new consumer has not drained its replay yet, so admission must read
	// closed before the stale mark clears.
	h.revocationCatchingUp.Store(true)
	h.watchRevocationCatchUp(ctx, fresh)
	h.unsubscribeReplaced(ctx, previous, "room revocation")
	return nil
}

// chatRecoveryGapPurged reports whether the stream no longer holds the sequence
// immediately after lastChatSeq.
func chatRecoveryGapPurged(lastChatSeq uint64, state nats.StreamState) bool {
	if state.Msgs > 0 {
		return state.FirstSeq > lastChatSeq+1
	}
	return state.LastSeq > lastChatSeq
}

// chatRecoveryStartOpt selects the starting position for a recreated chat
// consumer and reports whether a gap forces connected clients to reconnect.
func chatRecoveryStartOpt(lastChatSeq uint64, incarnationChanged bool, state nats.StreamState) (nats.SubOpt, bool) {
	if incarnationChanged || chatRecoveryGapPurged(lastChatSeq, state) {
		return nats.DeliverNew(), true
	}
	return nats.StartSequence(lastChatSeq + 1), false
}

// recoveryJitterDelay returns a random delay in [0, recoveryDisconnectMaxJitter].
func recoveryJitterDelay() time.Duration {
	var buf [8]byte
	if _, err := readRecoveryRand(buf[:]); err != nil {
		return 0
	}
	raw := int64(buf[0]) |
		int64(buf[1])<<8 |
		int64(buf[2])<<16 |
		int64(buf[3])<<24 |
		int64(buf[4])<<32 |
		int64(buf[5])<<40 |
		int64(buf[6])<<48 |
		int64(buf[7]&0x7f)<<56
	return time.Duration(raw % (int64(recoveryDisconnectMaxJitter) + 1))
}

// scheduleRecoveryDisconnects disconnects active clients in ascending random
// delay order inside one tracked goroutine so reconnects spread across the
// jitter window without blocking consumer recovery or hub shutdown.
func (h *Hub) scheduleRecoveryDisconnects(ctx context.Context) {
	h.mu.RLock()
	clients := make([]*Client, 0, len(h.Clients))
	for _, client := range h.Clients {
		clients = append(clients, client)
	}
	h.mu.RUnlock()
	if len(clients) == 0 {
		return
	}

	plan := make([]scheduledClientDisconnect, len(clients))
	for i, client := range clients {
		plan[i] = scheduledClientDisconnect{
			client: client,
			delay:  recoveryJitterDelay(),
		}
	}
	slices.SortFunc(plan, func(a, b scheduledClientDisconnect) int {
		return cmp.Compare(a.delay, b.delay)
	})

	h.lifecycleMu.Lock()
	if h.stopped.Load() {
		h.lifecycleMu.Unlock()
		return
	}
	h.clientEvictionWG.Add(1)
	h.lifecycleMu.Unlock()

	startTrackedGoroutine(func() {
		h.runRecoveryDisconnectPlan(ctx, plan)
	}, h.clientEvictionWG.Done)
}

// runRecoveryDisconnectPlan waits for each scheduled delay in order and hands
// each client off to a bounded worker pool so one stalled socket cannot delay
// healthy peers.
func (h *Hub) runRecoveryDisconnectPlan(ctx context.Context, plan []scheduledClientDisconnect) {
	workerCount := min(len(plan), maxParallelClientCloses)
	jobs := make(chan *Client, len(plan))
	var workers sync.WaitGroup
	for range workerCount {
		workers.Add(1)
		startTrackedGoroutine(func() {
			for client := range jobs {
				client.Disconnect(websocket.CloseTryAgainLater, recoveryDisconnectReason)
			}
		}, workers.Done)
	}
	defer func() {
		close(jobs)
		workers.Wait()
	}()

	var elapsed time.Duration
	for _, item := range plan {
		if !recoveryDisconnectDelayFunc(ctx, item.delay-elapsed) {
			return
		}
		elapsed = item.delay
		if h.stopped.Load() {
			return
		}
		if !item.client.evictionScheduled.CompareAndSwap(false, true) {
			continue
		}
		item.client.reserveControlFrameClose(websocket.CloseTryAgainLater, recoveryDisconnectReason)
		jobs <- item.client
	}
}

// applyChatRecoveryState updates incarnation, replay availability, and recovery
// sequence after replacement consumers are installed, then disconnects clients
// when resynchronization is required.
func (h *Hub) applyChatRecoveryState(
	ctx context.Context,
	newIncarnation string,
	incarnationChanged bool,
	mustReconnect bool,
	lastChatSeq uint64,
	state nats.StreamState,
) {
	h.applyChatRecoveryStateFor(
		ctx,
		nil,
		newIncarnation,
		incarnationChanged,
		mustReconnect,
		lastChatSeq,
		state,
	)
}

func (h *Hub) applyChatRecoveryStateFor(
	ctx context.Context,
	tracker *chatSeqTracker,
	newIncarnation string,
	incarnationChanged bool,
	mustReconnect bool,
	lastChatSeq uint64,
	state nats.StreamState,
) {
	if incarnationChanged {
		h.chatReplayPermanentlyDisabled.Store(true)
		h.chatReplayAvailable.Store(false)
		h.setChatStreamIncarnation(newIncarnation)
		h.finishChatRecovery(tracker, state.LastSeq, true)
		h.Logger.WarnContext(ctx, "Chat stream was recreated; resume replay is disabled until the hub restarts")
	} else if mustReconnect {
		h.finishChatRecovery(tracker, state.LastSeq, false)
		h.Logger.WarnContext(ctx, "Chat stream purged messages before consumer recovery; disconnecting clients to resynchronize",
			"last_delivered_seq", lastChatSeq,
			"stream_first_seq", state.FirstSeq,
			"stream_last_seq", state.LastSeq)
	} else {
		h.activateChatSeqTracker(tracker)
	}
	if mustReconnect {
		h.pendingChatReconnect.Store(false)
		h.scheduleRecoveryDisconnects(ctx)
	}
}

// resubscribeChatAndNotifications replaces both live push consumers. When the
// chat stream incarnation is unchanged and the next sequence is still retained,
// the chat consumer resumes from the effective last handled sequence + 1 so
// connected clients stay attached without missing messages. If the stream was
// recreated or messages were purged past that sequence, it falls back to
// DeliverNew and disconnects active clients in parallel with close code 1013
// and jitter so they reconnect and resynchronize. A recreated stream also
// stores the new incarnation, resets the tracked sequence, and disables resume
// replay until the hub restarts.
func (h *Hub) resubscribeChatAndNotifications(ctx context.Context) error {
	streamInfo, err := h.js.StreamInfo(h.streamChat)
	if err != nil {
		return fmt.Errorf("load chat stream metadata: %w", err)
	}
	if streamInfo == nil || streamInfo.Created.IsZero() {
		return errors.New("chat stream incarnation is unavailable")
	}
	lastChatSeq := h.effectiveLastChatSeq()
	newIncarnation := streamInfo.Created.UTC().Format(time.RFC3339Nano)
	incarnationChanged := newIncarnation != h.currentChatStreamIncarnation()
	chatStartOpt, mustReconnect := chatRecoveryStartOpt(lastChatSeq, incarnationChanged, streamInfo.State)
	if h.pendingChatReconnect.Load() {
		chatStartOpt = nats.DeliverNew()
		mustReconnect = true
	}

	tracker := h.newChatSeqTracker(incarnationChanged || mustReconnect)
	defer h.abortChatSeqTracker(tracker)
	freshChat, freshNotif, err := h.subscribeJetStreamChatConsumers(ctx, chatStartOpt, tracker)
	if err != nil {
		if mustReconnect {
			h.pendingChatReconnect.Store(true)
		}
		return fmt.Errorf("resubscribe chat and notifications: %w", err)
	}
	h.subsMu.Lock()
	if h.stopped.Load() {
		h.subsMu.Unlock()
		h.unsubscribeReplaced(ctx, freshChat, "chat")
		h.unsubscribeReplaced(ctx, freshNotif, "notification")
		return errors.New("hub is stopping")
	}
	previousChat, previousNotif := h.chatSub, h.notifSub
	h.chatSub, h.notifSub = freshChat, freshNotif
	for _, previous := range []*nats.Subscription{previousChat, previousNotif} {
		if previous != nil {
			h.subs = removeSubscription(h.subs, previous)
		}
	}
	h.subs = append(h.subs, freshChat, freshNotif)
	h.subsMu.Unlock()

	h.applyChatRecoveryStateFor(ctx, tracker, newIncarnation, incarnationChanged, mustReconnect, lastChatSeq, streamInfo.State)
	h.unsubscribeReplaced(ctx, previousChat, "chat")
	h.unsubscribeReplaced(ctx, previousNotif, "notification")
	return nil
}
