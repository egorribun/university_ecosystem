package hub

import (
	"context"
	"errors"
	"slices"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/nats-io/nats.go"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// infoReport is what the server reports for one consumer; a nil err means present.
type infoReport struct{ err error }

// consumerInfoReports drives the package-level consumer-info seam. The seam is
// wrapped once at package initialisation, before any hub goroutine exists, so a
// test chooses what the server reports through this map and never writes the
// seam while a hub's watcher goroutines are reading it.
var consumerInfoReports sync.Map // *nats.Subscription -> infoReport

func init() {
	original := revocationConsumerInfoFunc
	revocationConsumerInfoFunc = func(sub *nats.Subscription) (*nats.ConsumerInfo, error) {
		if reported, ok := consumerInfoReports.Load(sub); ok {
			if err := reported.(infoReport).err; err != nil {
				return nil, err
			}
			return &nats.ConsumerInfo{}, nil
		}
		return original(sub)
	}
}

func reportConsumerInfo(t *testing.T, sub *nats.Subscription, err error) {
	t.Helper()
	consumerInfoReports.Store(sub, infoReport{err: err})
	t.Cleanup(func() { consumerInfoReports.Delete(sub) })
}

func TestConsumerKindNamesTheConsumersInLogs(t *testing.T) {
	assert.Equal(t, "chat and notification", consumerChat.String())
	assert.Equal(t, "cache invalidation", consumerInvalidation.String())
	assert.Equal(t, "room revocation", consumerRevocation.String())
	assert.Equal(t, "unknown", consumerKind(1<<9).String())
}

func TestRecreatableConsumersFollowTheDeliveryMode(t *testing.T) {
	h := setupTestHub()

	h.enableJetStream = false
	assert.Equal(t, uint32(consumerInvalidation|consumerRevocation), h.recreatableConsumers(),
		"Core NATS subscriptions are restored by the client library")

	h.enableJetStream = true
	assert.Equal(t, uint32(consumerInvalidation|consumerRevocation|consumerChat), h.recreatableConsumers())
}

func TestStaleConsumerMarksAccumulateAndClearIndividually(t *testing.T) {
	h := setupTestHub()

	assert.Equal(t, uint32(consumerChat), h.markConsumersStale(uint32(consumerChat)))
	assert.Equal(t, uint32(consumerChat|consumerRevocation), h.markConsumersStale(uint32(consumerRevocation)))

	h.clearConsumerStale(consumerChat)
	assert.Equal(t, uint32(consumerRevocation), h.staleConsumers.Load())
	h.clearConsumerStale(consumerRevocation)
	assert.Zero(t, h.staleConsumers.Load())
}

// consumerProbeHub returns a started hub plus real, valid subscriptions that
// stand in for the four consumers, and a switchboard for what the server reports.
func consumerProbeHub(t *testing.T, jetStream bool) (*Hub, map[consumerKind]*nats.Subscription, *nats.Subscription) {
	t.Helper()
	recorder := &consumerRecorder{events: &eventLog{}}
	h, _, _ := admissionHub(t, recorder, nil)
	h.enableJetStream = jetStream
	subscribe := func(subject string) *nats.Subscription {
		sub, err := h.Nats.SubscribeSync(subject)
		require.NoError(t, err)
		return sub
	}
	subs := map[consumerKind]*nats.Subscription{
		consumerInvalidation: subscribe("probe.invalidate"),
		consumerRevocation:   subscribe("probe.revoke"),
		consumerChat:         subscribe("probe.chat"),
	}
	notif := subscribe("probe.notifications")
	h.subsMu.Lock()
	h.invalidationSub = subs[consumerInvalidation]
	h.revocationSub = subs[consumerRevocation]
	h.chatSub, h.notifSub = subs[consumerChat], notif
	h.subsMu.Unlock()

	for _, sub := range []*nats.Subscription{
		subs[consumerInvalidation], subs[consumerRevocation], subs[consumerChat], notif,
	} {
		reportConsumerInfo(t, sub, nil)
	}
	return h, subs, notif
}

// The recovery loop calls probeAndMarkLostConsumers on every tick. With every
// consumer present it must neither close admission nor log; once the server drops
// one it must close admission for exactly the lost consumers and keep any that
// were already pending.
func TestProbeAndMarkLostConsumersClosesAdmissionOnlyForLostConsumers(t *testing.T) {
	t.Run("every consumer present", func(t *testing.T) {
		h, _, _ := consumerProbeHub(t, true)

		assert.Zero(t, h.probeAndMarkLostConsumers(t.Context()))
		assert.Zero(t, h.staleConsumers.Load(), "no consumer is marked stale")
	})

	t.Run("a dropped consumer is marked and joins the pending set", func(t *testing.T) {
		h, subs, _ := consumerProbeHub(t, true)
		reportConsumerInfo(t, subs[consumerRevocation], nats.ErrConsumerNotFound)
		h.markConsumersStale(uint32(consumerChat))

		pending := h.probeAndMarkLostConsumers(t.Context())

		want := uint32(consumerChat | consumerRevocation)
		assert.Equal(t, want, pending)
		assert.Equal(t, want, h.staleConsumers.Load())
	})
}

func TestProbeConsumersReportsOnlyConsumersTheServerDropped(t *testing.T) {
	notFound := nats.ErrConsumerNotFound

	t.Run("all present", func(t *testing.T) {
		h, _, _ := consumerProbeHub(t, true)
		assert.Zero(t, h.probeConsumers())
	})

	t.Run("each consumer", func(t *testing.T) {
		for kind, want := range map[consumerKind]uint32{
			consumerInvalidation: uint32(consumerInvalidation),
			consumerRevocation:   uint32(consumerRevocation),
			consumerChat:         uint32(consumerChat),
		} {
			h, subs, _ := consumerProbeHub(t, true)
			reportConsumerInfo(t, subs[kind], notFound)
			assert.Equal(t, want, h.probeConsumers(), kind.String())
		}
	})

	t.Run("a lost notification consumer recreates the chat pair", func(t *testing.T) {
		h, _, notif := consumerProbeHub(t, true)
		reportConsumerInfo(t, notif, notFound)
		assert.Equal(t, uint32(consumerChat), h.probeConsumers())
	})

	t.Run("an invalid subscription is a lost consumer", func(t *testing.T) {
		h, subs, _ := consumerProbeHub(t, true)
		require.NoError(t, subs[consumerRevocation].Unsubscribe())
		assert.Equal(t, uint32(consumerRevocation), h.probeConsumers())
	})

	t.Run("a transient API error does not mark a consumer lost", func(t *testing.T) {
		h, subs, notif := consumerProbeHub(t, true)
		reportConsumerInfo(t, subs[consumerInvalidation], errors.New("request timeout"))
		reportConsumerInfo(t, notif, nats.ErrTimeout)
		assert.Zero(t, h.probeConsumers())
	})

	t.Run("core delivery has no chat consumer to probe", func(t *testing.T) {
		h, subs, notif := consumerProbeHub(t, false)
		reportConsumerInfo(t, subs[consumerChat], notFound)
		reportConsumerInfo(t, notif, notFound)
		assert.Zero(t, h.probeConsumers())
	})

	t.Run("consumers that were never created are skipped", func(t *testing.T) {
		h, _, _ := consumerProbeHub(t, true)
		h.subsMu.Lock()
		h.invalidationSub, h.revocationSub, h.chatSub, h.notifSub = nil, nil, nil, nil
		h.subsMu.Unlock()
		assert.Zero(t, h.probeConsumers())
	})
}

func TestResubscribeConsumersRetriesOnlyWhatFailed(t *testing.T) {
	recorder := &consumerRecorder{events: &eventLog{}}
	h, _, ctx := admissionHub(t, recorder, nil)
	js, err := h.Nats.JetStream()
	require.NoError(t, err)
	var calls atomic.Int32
	failRevocation := atomic.Bool{}
	failRevocation.Store(true)
	h.subscribeCacheInvalidations = func(handler nats.MsgHandler, opts ...nats.SubOpt) (*nats.Subscription, error) {
		// The recovery order is invalidation, then revocation.
		if calls.Add(1)%2 == 0 && failRevocation.Load() {
			return nil, errors.New("synthetic revocation failure")
		}
		return js.Subscribe("cache.invalidate", handler, opts...)
	}
	h.markConsumersStale(uint32(consumerInvalidation | consumerRevocation))

	remaining, err := h.resubscribeConsumers(ctx, uint32(consumerInvalidation|consumerRevocation))

	require.ErrorContains(t, err, "recreate room revocation consumer")
	assert.Equal(t, uint32(consumerRevocation), remaining, "only the consumer that failed stays pending")
	assert.Equal(t, uint32(consumerRevocation), h.staleConsumers.Load(), "the recreated invalidation consumer reopened its share")

	failRevocation.Store(false)
	remaining, err = h.resubscribeConsumers(ctx, uint32(consumerRevocation))
	require.NoError(t, err)
	assert.Zero(t, remaining)
	assert.Zero(t, h.staleConsumers.Load())
}

func TestResubscribeConsumersNamesTheFailingConsumer(t *testing.T) {
	h := setupTestHub()
	h.enableJetStream = true
	h.js = &scriptedSubscribeJetStream{streamInfo: func(string, ...nats.JSOpt) (*nats.StreamInfo, error) {
		return nil, errors.New("stream unavailable")
	}}

	remaining, err := h.resubscribeConsumers(context.Background(), uint32(consumerChat))

	require.ErrorContains(t, err, "recreate chat and notification consumer")
	assert.Equal(t, uint32(consumerChat), remaining)
}

func TestResubscribeCacheRevocationReplacesTheConsumerAndClosesAdmissionUntilItDrains(t *testing.T) {
	recorder := &consumerRecorder{events: &eventLog{}}
	h, _, ctx := admissionHub(t, recorder, nil)
	require.NoError(t, h.SubscribeToNATS(ctx))
	require.Eventually(t, func() bool { return !h.AdmissionClosed() }, 5*time.Second, 5*time.Millisecond)
	h.subsMu.Lock()
	previous := h.revocationSub
	h.subsMu.Unlock()
	require.NotNil(t, previous)

	require.NoError(t, h.resubscribeCacheRevocation(ctx))

	h.subsMu.Lock()
	fresh := h.revocationSub
	subs := append([]*nats.Subscription(nil), h.subs...)
	h.subsMu.Unlock()
	assert.NotSame(t, previous, fresh)
	assert.False(t, slices.Contains(subs, previous), "the replaced consumer leaves the drain list")
	assert.True(t, slices.Contains(subs, fresh), "the new consumer joins the drain list")
	assert.False(t, previous.IsValid(), "the replaced consumer is removed")
	require.Eventually(t, func() bool { return !h.AdmissionClosed() }, 5*time.Second, 5*time.Millisecond,
		"admission reopens once the new consumer's replay has drained")
	count := 0
	recorder.mu.Lock()
	for _, creation := range recorder.creates {
		if consumerFilter(creation) == "cache.revoke" {
			count++
		}
	}
	recorder.mu.Unlock()
	assert.Equal(t, 2, count, "startup and recovery each created a cache.revoke consumer")
}

func TestResubscribeCacheRevocationReportsFailuresAndShutdown(t *testing.T) {
	t.Run("subscribe failure", func(t *testing.T) {
		recorder := &consumerRecorder{events: &eventLog{}}
		h, _, ctx := admissionHub(t, recorder, nil)
		h.subscribeCacheInvalidations = func(nats.MsgHandler, ...nats.SubOpt) (*nats.Subscription, error) {
			return nil, errors.New("synthetic subscribe failure")
		}

		require.ErrorContains(t, h.resubscribeCacheRevocation(ctx), "resubscribe room revocation")
	})

	t.Run("hub stopping", func(t *testing.T) {
		recorder := &consumerRecorder{events: &eventLog{}}
		h, _, ctx := admissionHub(t, recorder, nil)
		js, err := h.Nats.JetStream()
		require.NoError(t, err)
		h.js = js
		h.stopped.Store(true)

		require.ErrorContains(t, h.resubscribeCacheRevocation(ctx), "hub is stopping")
		h.subsMu.Lock()
		defer h.subsMu.Unlock()
		assert.Empty(t, h.subs, "a consumer opened during shutdown must not stay on the drain list")
		assert.Nil(t, h.revocationSub)
	})
}

func chatRecoveryHub(t *testing.T, created time.Time) (*Hub, *scriptedSubscribeJetStream, *[]string) {
	t.Helper()
	h := setupTestHub()
	h.Nats = &nats.Conn{}
	h.enableJetStream = true
	enableSecureReplayForTest(h)
	h.chatStreamIncarnation = created.UTC().Format(time.RFC3339Nano)
	var subjects []string
	js := &scriptedSubscribeJetStream{
		subscribe: func(subject string, _ nats.MsgHandler, _ ...nats.SubOpt) (*nats.Subscription, error) {
			subjects = append(subjects, subject)
			return &nats.Subscription{}, nil
		},
		streamInfo: func(string, ...nats.JSOpt) (*nats.StreamInfo, error) {
			return &nats.StreamInfo{Created: created}, nil
		},
	}
	h.js = js
	return h, js, &subjects
}

func TestResubscribeChatAndNotificationsSwapsBothConsumers(t *testing.T) {
	created := time.Date(2026, time.December, 1, 8, 0, 0, 0, time.UTC)
	h, _, subjects := chatRecoveryHub(t, created)
	previousChat, previousNotif := &nats.Subscription{}, &nats.Subscription{}
	h.subsMu.Lock()
	h.chatSub, h.notifSub = previousChat, previousNotif
	h.subs = []*nats.Subscription{previousChat, previousNotif}
	h.subsMu.Unlock()

	require.NoError(t, h.resubscribeChatAndNotifications(context.Background()))

	assert.Equal(t, []string{"chat.*", "notifications.*"}, *subjects)
	h.subsMu.Lock()
	defer h.subsMu.Unlock()
	assert.NotSame(t, previousChat, h.chatSub)
	assert.NotSame(t, previousNotif, h.notifSub)
	require.Len(t, h.subs, 2)
	assert.Same(t, h.chatSub, h.subs[0])
	assert.Same(t, h.notifSub, h.subs[1])
	assert.True(t, h.chatReplayAvailable.Load(), "the same stream keeps resume replay on")
}

func TestResubscribeChatAndNotificationsDisablesReplayForARecreatedStream(t *testing.T) {
	created := time.Date(2026, time.December, 1, 8, 0, 0, 0, time.UTC)
	h, js, _ := chatRecoveryHub(t, created)
	js.streamInfo = func(string, ...nats.JSOpt) (*nats.StreamInfo, error) {
		return &nats.StreamInfo{Created: created.Add(time.Hour)}, nil
	}

	require.NoError(t, h.resubscribeChatAndNotifications(context.Background()))

	assert.False(t, h.chatReplayAvailable.Load(), "resume positions of a recreated stream are meaningless")
	assert.True(t, h.chatReplayPermanentlyDisabled.Load())
	assert.Equal(t, created.Add(time.Hour).UTC().Format(time.RFC3339Nano), h.currentChatStreamIncarnation())
}

func TestResubscribeChatAndNotificationsFailureModes(t *testing.T) {
	created := time.Date(2026, time.December, 1, 8, 0, 0, 0, time.UTC)

	t.Run("stream metadata unavailable", func(t *testing.T) {
		h, js, _ := chatRecoveryHub(t, created)
		js.streamInfo = func(string, ...nats.JSOpt) (*nats.StreamInfo, error) { return nil, errors.New("down") }
		require.ErrorContains(t, h.resubscribeChatAndNotifications(context.Background()), "load chat stream metadata")
	})

	t.Run("stream incarnation unavailable", func(t *testing.T) {
		h, js, _ := chatRecoveryHub(t, created)
		js.streamInfo = func(string, ...nats.JSOpt) (*nats.StreamInfo, error) { return &nats.StreamInfo{}, nil }
		require.ErrorContains(t, h.resubscribeChatAndNotifications(context.Background()), "incarnation is unavailable")
	})

	t.Run("subscribe failure", func(t *testing.T) {
		h, js, _ := chatRecoveryHub(t, created)
		js.subscribe = func(string, nats.MsgHandler, ...nats.SubOpt) (*nats.Subscription, error) {
			return nil, errors.New("synthetic subscribe failure")
		}
		require.ErrorContains(t, h.resubscribeChatAndNotifications(context.Background()), "resubscribe chat and notifications")
	})

	t.Run("hub stopping", func(t *testing.T) {
		h, _, _ := chatRecoveryHub(t, created)
		h.stopped.Store(true)
		require.ErrorContains(t, h.resubscribeChatAndNotifications(context.Background()), "hub is stopping")
		h.subsMu.Lock()
		defer h.subsMu.Unlock()
		assert.Empty(t, h.subs)
		assert.Nil(t, h.chatSub)
	})
}

func TestUnsubscribeReplacedToleratesMissingAndDroppedConsumers(t *testing.T) {
	recorder := &consumerRecorder{events: &eventLog{}}
	h, _, ctx := admissionHub(t, recorder, nil)

	h.unsubscribeReplaced(ctx, nil, "chat")
	h.unsubscribeReplaced(ctx, &nats.Subscription{}, "chat")

	sub, err := h.Nats.SubscribeSync("replaced.consumer")
	require.NoError(t, err)
	h.Nats.Close()
	h.unsubscribeReplaced(ctx, sub, "chat") // the failure is logged, not returned
}

// A consumer the server drops while the connection stays up closes admission and
// readiness until the recovery loop has replaced it.
func TestDroppedConsumerClosesAdmissionUntilItIsRecreated(t *testing.T) {
	events := &eventLog{}
	recorder := &consumerRecorder{events: events}
	client := &admissionResetClient{events: events}
	h, _, ctx := admissionHub(t, recorder, client)
	js, err := h.Nats.JetStream()
	require.NoError(t, err)
	h.consumerProbeInterval = 20 * time.Millisecond

	// Every seam is set before SubscribeToNATS starts the hub's goroutines. The
	// first two calls are the startup consumers (invalidation, then revocation);
	// later calls are recoveries, which the test fails once and then holds.
	release := make(chan struct{})
	var calls, recreations atomic.Int32
	failures := atomic.Int32{}
	failures.Store(1)
	h.subscribeCacheInvalidations = func(handler nats.MsgHandler, opts ...nats.SubOpt) (*nats.Subscription, error) {
		call := calls.Add(1)
		if call <= 2 {
			subject := "cache.invalidate"
			if call == 2 {
				subject = "cache.revoke"
			}
			return js.Subscribe(subject, handler, opts...)
		}
		if failures.Add(-1) >= 0 {
			return nil, errors.New("synthetic recreation failure")
		}
		recreations.Add(1)
		<-release
		return js.Subscribe("cache.invalidate", handler, opts...)
	}
	require.NoError(t, h.SubscribeToNATS(ctx))
	require.Eventually(t, func() bool { return !h.AdmissionClosed() }, 5*time.Second, 5*time.Millisecond)

	h.subsMu.Lock()
	dropped := h.invalidationSub
	h.subsMu.Unlock()
	reportConsumerInfo(t, dropped, nats.ErrConsumerNotFound)

	require.Eventually(t, func() bool { return h.staleConsumers.Load() == uint32(consumerInvalidation) }, 5*time.Second, 5*time.Millisecond,
		"the probe must notice the dropped consumer")
	assert.True(t, h.AdmissionClosed(), "readiness must report the lost consumer")
	require.Eventually(t, func() bool { return recreations.Load() == 1 }, 10*time.Second, 5*time.Millisecond,
		"the first recreation fails and is retried")
	assert.True(t, h.AdmissionClosed(), "admission stays closed while the replacement is still being created")

	close(release)
	require.Eventually(t, func() bool { return !h.AdmissionClosed() && h.staleConsumers.Load() == 0 }, 5*time.Second, 5*time.Millisecond,
		"admission reopens once the consumer is back")
	assert.Len(t, recorder.invalidateCreates(), 2)
}

// After a reconnect every consumer is recreated, not only the invalidation one.
func TestReconnectRecreatesTheRevocationConsumerToo(t *testing.T) {
	events := &eventLog{}
	recorder := &consumerRecorder{events: events}
	client := &admissionResetClient{events: events}
	h, reconnects, ctx := admissionHub(t, recorder, client)
	require.NoError(t, h.SubscribeToNATS(ctx))
	require.Eventually(t, func() bool { return !h.AdmissionClosed() }, 5*time.Second, 5*time.Millisecond)
	revocationCreates := func() int {
		recorder.mu.Lock()
		defer recorder.mu.Unlock()
		count := 0
		for _, creation := range recorder.creates {
			if consumerFilter(creation) == "cache.revoke" {
				count++
			}
		}
		return count
	}
	require.Equal(t, 1, revocationCreates())

	reconnects.Add(1)

	require.Eventually(t, func() bool { return revocationCreates() == 2 }, 5*time.Second, 5*time.Millisecond,
		"the cache.revoke consumer must be recreated after a reconnect")
	require.Eventually(t, func() bool { return !h.AdmissionClosed() }, 5*time.Second, 10*time.Millisecond)
}

// A hub built without NewHub has no probe interval; the recovery loop falls back
// to the default and still opens admission.
func TestRecoveryLoopDefaultsTheProbeInterval(t *testing.T) {
	events := &eventLog{}
	recorder := &consumerRecorder{events: events}
	h, _, ctx := admissionHub(t, recorder, &admissionResetClient{events: events})
	h.consumerProbeInterval = 0

	require.NoError(t, h.SubscribeToNATS(ctx))

	require.Eventually(t, func() bool { return !h.AdmissionClosed() }, 5*time.Second, 5*time.Millisecond)
}

// endsWhileWaiting is alive when it is asked and done when it is waited for,
// which is a cancellation that arrives during the delay.
type endsWhileWaiting struct{ context.Context }

func (endsWhileWaiting) Done() <-chan struct{} {
	done := make(chan struct{})
	close(done)
	return done
}

func TestRecoveryDisconnectDelayStopsWhenCancelledWhileWaiting(t *testing.T) {
	assert.False(t, recoveryDisconnectDelayFunc(endsWhileWaiting{context.Background()}, time.Hour))
}

func TestOnlyALostInvalidationConsumerClosesAdmissionAndAsksForAReset(t *testing.T) {
	h := setupTestHub()
	h.authCacheAdmissionClosed.Store(false)
	needReset := false

	h.closeForLostInvalidations(0, &needReset)
	h.closeForLostInvalidations(uint32(consumerRevocation|consumerChat), &needReset)
	assert.False(t, h.authCacheAdmissionClosed.Load())
	assert.False(t, needReset)

	h.closeForLostInvalidations(uint32(consumerInvalidation|consumerRevocation), &needReset)
	assert.True(t, h.authCacheAdmissionClosed.Load())
	assert.True(t, needReset)

	h.authCacheAdmissionClosed.Store(false)
	h.closeForLostInvalidations(0, &needReset)
	h.closeForLostInvalidations(uint32(consumerRevocation|consumerChat), &needReset)
	assert.False(t, h.authCacheAdmissionClosed.Load())
	assert.True(t, needReset)
}
