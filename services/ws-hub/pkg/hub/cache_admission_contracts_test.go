package hub

import (
	"log/slog"
	"sync/atomic"
	"testing"
	"time"

	"github.com/nats-io/nats.go"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestLostInvalidationConsumerClosesBarrierBeforeResubscription(t *testing.T) {
	events := &eventLog{}
	recorder := &consumerRecorder{events: events}
	client := &admissionResetClient{events: events}
	h, _, ctx := admissionHub(t, recorder, client)
	js, err := h.Nats.JetStream()
	require.NoError(t, err)
	h.consumerProbeInterval = 10 * time.Millisecond

	var calls atomic.Int32
	closedObserved := make(chan bool, 1)
	h.subscribeCacheInvalidations = func(handler nats.MsgHandler, opts ...nats.SubOpt) (*nats.Subscription, error) {
		call := calls.Add(1)
		if call == 1 {
			return js.Subscribe("cache.invalidate", handler, opts...)
		}
		if call == 2 {
			return js.Subscribe("cache.revoke", handler, opts...)
		}
		if call == 3 {
			closedObserved <- h.authCacheAdmissionClosed.Load()
		}
		return js.Subscribe("cache.invalidate", handler, opts...)
	}

	require.NoError(t, h.SubscribeToNATS(ctx))
	require.Eventually(t, func() bool { return !h.AdmissionClosed() }, 5*time.Second, 5*time.Millisecond)

	h.subsMu.Lock()
	live := h.invalidationSub
	h.subsMu.Unlock()
	reportConsumerInfo(t, live, nats.ErrConsumerNotFound)

	select {
	case wasClosed := <-closedObserved:
		assert.True(t, wasClosed, "admission barrier must close before resubscribing the lost invalidation consumer")
	case <-time.After(5 * time.Second):
		t.Fatal("recovery did not resubscribe cache.invalidate")
	}
	require.Eventually(t, func() bool { return !h.AdmissionClosed() }, 5*time.Second, 5*time.Millisecond)
}

func TestLostRevocationConsumerAloneDoesNotResetAuthCache(t *testing.T) {
	events := &eventLog{}
	recorder := &consumerRecorder{events: events}
	client := &admissionResetClient{events: events}
	h, _, ctx := admissionHub(t, recorder, client)
	h.consumerProbeInterval = 10 * time.Millisecond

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

	require.NoError(t, h.SubscribeToNATS(ctx))
	require.Eventually(t, func() bool { return !h.AdmissionClosed() }, 5*time.Second, 5*time.Millisecond)
	require.Equal(t, 1, revocationCreates())
	require.Equal(t, int32(1), client.resets.Load())

	h.subsMu.Lock()
	liveRevocation := h.revocationSub
	h.subsMu.Unlock()
	reportConsumerInfo(t, liveRevocation, nats.ErrConsumerNotFound)

	require.Eventually(t, func() bool {
		return revocationCreates() == 2 && !h.AdmissionClosed()
	}, 5*time.Second, 5*time.Millisecond)

	assert.Equal(t, int32(1), client.attempts.Load())
	assert.Equal(t, int32(1), client.resets.Load())
	assert.Equal(t, []string{"subscribe:cache.invalidate", "reset"}, filterOrder(events.snapshot(), "subscribe:cache.invalidate", "reset"))
}

func TestAuthCacheResetAfterLostInvalidationLogsLostNATSEvents(t *testing.T) {
	events := &eventLog{}
	recorder := &consumerRecorder{events: events}
	client := &admissionResetClient{events: events}
	h, _, ctx := admissionHub(t, recorder, client)
	logs := &lockedLogBuffer{}
	h.Logger = slog.New(slog.NewJSONHandler(logs, nil))
	h.consumerProbeInterval = 10 * time.Millisecond

	require.NoError(t, h.SubscribeToNATS(ctx))
	require.Eventually(t, func() bool { return !h.AdmissionClosed() }, 5*time.Second, 5*time.Millisecond)

	h.subsMu.Lock()
	live := h.invalidationSub
	h.subsMu.Unlock()
	reportConsumerInfo(t, live, nats.ErrConsumerNotFound)

	require.Eventually(t, func() bool {
		return client.resets.Load() == 2 && !h.AdmissionClosed()
	}, 5*time.Second, 5*time.Millisecond)

	const wantMsg = "Authorization cache reset after lost NATS events; WebSocket admission enabled"
	require.Eventually(t, func() bool {
		entries, err := decodeJSONLogLines(logs.String())
		if err != nil {
			return false
		}
		for _, entry := range entries {
			if entry["msg"] == wantMsg && entry["level"] == "INFO" {
				return true
			}
		}
		return false
	}, 5*time.Second, 5*time.Millisecond)
}

func TestCloseForLostInvalidationsPreservesExistingNeedReset(t *testing.T) {
	h := setupTestHub()
	h.authCacheAdmissionClosed.Store(false)
	needReset := true

	h.closeForLostInvalidations(0, &needReset)
	h.closeForLostInvalidations(uint32(consumerRevocation|consumerChat), &needReset)

	assert.False(t, h.authCacheAdmissionClosed.Load())
	assert.True(t, needReset)
}
