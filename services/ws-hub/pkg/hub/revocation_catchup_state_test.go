package hub

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/nats-io/nats.go"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestRevocationCatchUpPreservesAdmissionUntilConsumerDrains(t *testing.T) {
	cases := []struct {
		name        string
		connected   bool
		catchingUp  bool
		pending     uint64
		ackPending  int
		consumerErr error
		wantClosed  bool
		wantPoll    bool
		wantCalls   int
		wantReason  string
	}{
		{name: "disconnected closes admission", catchingUp: false, wantClosed: true, wantPoll: true, wantReason: "the NATS connection is down"},
		{name: "consumer error closes admission", connected: true, consumerErr: errors.New("position unavailable"), wantClosed: true, wantPoll: true, wantCalls: 1, wantReason: "the cache.revoke consumer position is unavailable"},
		{name: "drained opens closed barrier", connected: true, catchingUp: true, wantCalls: 1},
		{name: "drained keeps open barrier", connected: true, wantCalls: 1},
		{name: "pending keeps closed barrier", connected: true, catchingUp: true, pending: 1, wantClosed: true, wantPoll: true, wantCalls: 1, wantReason: "previous state"},
		{name: "unacknowledged keeps closed barrier", connected: true, catchingUp: true, ackPending: 1, wantClosed: true, wantPoll: true, wantCalls: 1, wantReason: "previous state"},
		{name: "live pending keeps open barrier", connected: true, pending: 1, wantCalls: 1, wantReason: "previous state"},
		{name: "live unacknowledged keeps open barrier", connected: true, ackPending: 1, wantCalls: 1, wantReason: "previous state"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			previous := revocationConsumerInfoFunc
			t.Cleanup(func() { revocationConsumerInfoFunc = previous })
			calls := 0
			revocationConsumerInfoFunc = func(*nats.Subscription) (*nats.ConsumerInfo, error) {
				calls++
				return &nats.ConsumerInfo{NumPending: tc.pending, NumAckPending: tc.ackPending}, tc.consumerErr
			}
			h := &Hub{
				Logger:                     slog.New(slog.NewTextHandler(io.Discard, nil)),
				revocationWatchdogInterval: 3 * time.Second,
				revocationConnected:        func(*nats.Conn) bool { return tc.connected },
			}
			h.revocationCatchingUp.Store(tc.catchingUp)
			reason := "previous state"

			delay := h.checkRevocationCatchUp(context.Background(), nil, &reason)

			assert.Equal(t, tc.wantClosed, h.RevocationCatchingUp())
			assert.Equal(t, tc.wantCalls, calls)
			assert.Equal(t, tc.wantReason, reason)
			if tc.wantPoll {
				require.Equal(t, revocationCatchUpPollInterval, delay)
			} else {
				require.Equal(t, h.revocationWatchdogInterval, delay)
			}
		})
	}
}

func TestCheckRevocationCatchUp_StaleWatcherCannotOpenBarrierAfterResubscribe(t *testing.T) {
	t.Run("drained stale watcher cannot open barrier", func(t *testing.T) {
		origConsumerInfo := revocationConsumerInfoFunc
		t.Cleanup(func() { revocationConsumerInfoFunc = origConsumerInfo })

		previous := &nats.Subscription{}
		fresh := &nats.Subscription{}
		require.NotSame(t, previous, fresh)

		entered := make(chan struct{})
		release := make(chan struct{})
		var enterOnce sync.Once
		revocationConsumerInfoFunc = func(sub *nats.Subscription) (*nats.ConsumerInfo, error) {
			switch sub {
			case previous:
				enterOnce.Do(func() { close(entered) })
				<-release
				return &nats.ConsumerInfo{NumPending: 0, NumAckPending: 0}, nil
			case fresh:
				return &nats.ConsumerInfo{NumPending: 1}, nil
			default:
				return nil, errors.New("unexpected subscription")
			}
		}

		h := &Hub{
			Logger:                     slog.New(slog.NewTextHandler(io.Discard, nil)),
			revocationWatchdogInterval: 3 * time.Second,
			revocationConnected:        func(*nats.Conn) bool { return true },
			natsReconnectCount:         func(*nats.Conn) uint64 { return 1 },
			revocationSub:              previous,
		}
		h.authCacheTracked.Store(true)
		h.authCacheAdmissionClosed.Store(false)
		h.revocationCatchingUp.Store(true)
		h.revocationDrainedReconnects.Store(0)
		h.observedNATSReconnects.Store(1)

		lastReason := "previous state"
		done := make(chan struct{})
		go func() {
			defer close(done)
			h.checkRevocationCatchUp(context.Background(), previous, &lastReason)
		}()

		enterTimer := time.NewTimer(2 * time.Second)
		defer enterTimer.Stop()
		select {
		case <-entered:
		case <-enterTimer.C:
			close(release)
			<-done
			t.Fatal("timed out waiting for consumer info check on previous subscription")
		}

		h.subsMu.Lock()
		h.revocationSub = fresh
		h.revocationCatchingUp.Store(true)
		h.subsMu.Unlock()

		close(release)
		doneTimer := time.NewTimer(2 * time.Second)
		defer doneTimer.Stop()
		select {
		case <-done:
		case <-doneTimer.C:
			t.Fatal("timed out waiting for stale checkRevocationCatchUp to return")
		}

		assert.True(t, h.AdmissionClosed())
		assert.True(t, h.RevocationCatchingUp())
		assert.Zero(t, h.revocationDrainedReconnects.Load())
		assert.Equal(t, "previous state", lastReason)
	})

	t.Run("stale watcher error cannot close barrier for fresh subscription", func(t *testing.T) {
		origConsumerInfo := revocationConsumerInfoFunc
		t.Cleanup(func() { revocationConsumerInfoFunc = origConsumerInfo })

		previous := &nats.Subscription{}
		fresh := &nats.Subscription{}
		require.NotSame(t, previous, fresh)

		entered := make(chan struct{})
		release := make(chan struct{})
		var enterOnce sync.Once
		revocationConsumerInfoFunc = func(sub *nats.Subscription) (*nats.ConsumerInfo, error) {
			switch sub {
			case previous:
				enterOnce.Do(func() { close(entered) })
				<-release
				return nil, errors.New("stale sub error")
			case fresh:
				return &nats.ConsumerInfo{NumPending: 1}, nil
			default:
				return nil, errors.New("unexpected subscription")
			}
		}

		h := &Hub{
			Logger:                     slog.New(slog.NewTextHandler(io.Discard, nil)),
			revocationWatchdogInterval: 3 * time.Second,
			revocationConnected:        func(*nats.Conn) bool { return true },
			natsReconnectCount:         func(*nats.Conn) uint64 { return 1 },
			revocationSub:              previous,
		}
		h.authCacheTracked.Store(true)
		h.authCacheAdmissionClosed.Store(false)
		h.revocationCatchingUp.Store(false)
		h.revocationDrainedReconnects.Store(1)
		h.observedNATSReconnects.Store(1)

		lastReason := "previous state"
		done := make(chan struct{})
		go func() {
			defer close(done)
			h.checkRevocationCatchUp(context.Background(), previous, &lastReason)
		}()

		enterTimer := time.NewTimer(2 * time.Second)
		defer enterTimer.Stop()
		select {
		case <-entered:
		case <-enterTimer.C:
			close(release)
			<-done
			t.Fatal("timed out waiting for consumer info check on previous subscription")
		}

		h.subsMu.Lock()
		h.revocationSub = fresh
		h.revocationCatchingUp.Store(false)
		h.subsMu.Unlock()

		close(release)
		doneTimer := time.NewTimer(2 * time.Second)
		defer doneTimer.Stop()
		select {
		case <-done:
		case <-doneTimer.C:
			t.Fatal("timed out waiting for stale checkRevocationCatchUp to return")
		}

		assert.False(t, h.RevocationCatchingUp())
		assert.Equal(t, "previous state", lastReason)
	})

	t.Run("replaced subscription returns before consumer info check", func(t *testing.T) {
		origConsumerInfo := revocationConsumerInfoFunc
		t.Cleanup(func() { revocationConsumerInfoFunc = origConsumerInfo })

		previous := &nats.Subscription{}
		fresh := &nats.Subscription{}
		require.NotSame(t, previous, fresh)

		var calls atomic.Int32
		revocationConsumerInfoFunc = func(*nats.Subscription) (*nats.ConsumerInfo, error) {
			calls.Add(1)
			return nil, errors.New("unexpected consumer info call")
		}

		h := &Hub{
			Logger:                     slog.New(slog.NewTextHandler(io.Discard, nil)),
			revocationWatchdogInterval: 3 * time.Second,
			revocationConnected:        func(*nats.Conn) bool { return true },
			natsReconnectCount:         func(*nats.Conn) uint64 { return 1 },
			revocationSub:              fresh,
		}
		h.revocationCatchingUp.Store(false)
		h.revocationDrainedReconnects.Store(1)

		lastReason := "previous state"
		delay := h.checkRevocationCatchUp(context.Background(), previous, &lastReason)

		assert.Equal(t, h.revocationWatchdogInterval, delay)
		assert.Zero(t, calls.Load())
		assert.False(t, h.RevocationCatchingUp())
		assert.Equal(t, "previous state", lastReason)
	})
}

func TestAwaitRevocationCatchUp_ExitsWhenSubscriptionReplaced(t *testing.T) {
	origConsumerInfo := revocationConsumerInfoFunc
	t.Cleanup(func() { revocationConsumerInfoFunc = origConsumerInfo })

	server := newMockNatsServer(t)
	nc, err := nats.Connect(server.Addr())
	require.NoError(t, err)
	t.Cleanup(nc.Close)

	previous, err := nc.SubscribeSync("cache.revoke")
	require.NoError(t, err)
	fresh, err := nc.SubscribeSync("cache.revoke")
	require.NoError(t, err)
	require.NotSame(t, previous, fresh)
	require.True(t, previous.IsValid())

	var previousCalls atomic.Int32
	revocationConsumerInfoFunc = func(sub *nats.Subscription) (*nats.ConsumerInfo, error) {
		if sub == previous {
			previousCalls.Add(1)
		}
		return &nats.ConsumerInfo{NumPending: 1}, nil
	}

	h := &Hub{
		Logger:                     slog.New(slog.NewTextHandler(io.Discard, nil)),
		revocationWatchdogInterval: 3 * time.Second,
		revocationConnected:        func(*nats.Conn) bool { return true },
		natsReconnectCount:         func(*nats.Conn) uint64 { return 1 },
		revocationSub:              fresh,
	}
	h.revocationCatchingUp.Store(false)
	h.revocationDrainedReconnects.Store(1)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	done := make(chan struct{})
	go func() {
		defer close(done)
		h.awaitRevocationCatchUp(ctx, previous)
	}()

	timer := time.NewTimer(2 * time.Second)
	defer timer.Stop()
	select {
	case <-done:
	case <-timer.C:
		cancel()
		<-done
		t.Fatal("awaitRevocationCatchUp did not exit after subscription replacement")
	}

	assert.Zero(t, previousCalls.Load())
	assert.False(t, h.RevocationCatchingUp())
}

func TestCheckRevocationCatchUp_StaleWatcherDoesNotFlipCatchingUpWhenReconnectsDiffer(t *testing.T) {
	origConsumerInfo := revocationConsumerInfoFunc
	t.Cleanup(func() { revocationConsumerInfoFunc = origConsumerInfo })

	previous := &nats.Subscription{}
	fresh := &nats.Subscription{}
	require.NotSame(t, previous, fresh)

	var calls atomic.Int32
	revocationConsumerInfoFunc = func(*nats.Subscription) (*nats.ConsumerInfo, error) {
		calls.Add(1)
		return nil, errors.New("unexpected consumer info call")
	}

	h := &Hub{
		Logger:                     slog.New(slog.NewTextHandler(io.Discard, nil)),
		revocationWatchdogInterval: 3 * time.Second,
		revocationConnected:        func(*nats.Conn) bool { return true },
		natsReconnectCount:         func(*nats.Conn) uint64 { return 1 },
		revocationSub:              fresh,
	}
	h.revocationDrainedReconnects.Store(2)
	h.revocationCatchingUp.Store(false)

	lastReason := ""
	delay := h.checkRevocationCatchUp(context.Background(), previous, &lastReason)

	assert.Equal(t, h.revocationWatchdogInterval, delay)
	assert.Zero(t, calls.Load())
	assert.False(t, h.revocationCatchingUp.Load())
	assert.Equal(t, "", lastReason)
}

func TestCheckRevocationCatchUp_StaleWatcherDoesNotCloseAdmissionOnSessionChangeAfterConsumerInfo(t *testing.T) {
	origConsumerInfo := revocationConsumerInfoFunc
	t.Cleanup(func() { revocationConsumerInfoFunc = origConsumerInfo })

	previous := &nats.Subscription{}
	fresh := &nats.Subscription{}
	require.NotSame(t, previous, fresh)

	var calls atomic.Int32
	var reconnects atomic.Uint64
	h := &Hub{
		Logger:                     slog.New(slog.NewTextHandler(io.Discard, nil)),
		revocationWatchdogInterval: 3 * time.Second,
		revocationConnected:        func(*nats.Conn) bool { return true },
		natsReconnectCount:         func(*nats.Conn) uint64 { return reconnects.Load() },
		revocationSub:              previous,
	}
	h.revocationDrainedReconnects.Store(0)
	h.revocationCatchingUp.Store(false)

	revocationConsumerInfoFunc = func(sub *nats.Subscription) (*nats.ConsumerInfo, error) {
		require.Same(t, previous, sub)
		calls.Add(1)
		h.subsMu.Lock()
		h.revocationSub = fresh
		h.subsMu.Unlock()
		reconnects.Store(1)
		return &nats.ConsumerInfo{NumPending: 0, NumAckPending: 0}, nil
	}

	lastReason := ""
	delay := h.checkRevocationCatchUp(context.Background(), previous, &lastReason)

	assert.Equal(t, revocationCatchUpPollInterval, delay)
	assert.Equal(t, int32(1), calls.Load())
	assert.False(t, h.revocationCatchingUp.Load())
	assert.Equal(t, "", lastReason)
}

func TestCheckRevocationCatchUp_StaleWatcherDoesNotCloseAdmissionWhenConnectionDown(t *testing.T) {
	origConsumerInfo := revocationConsumerInfoFunc
	t.Cleanup(func() { revocationConsumerInfoFunc = origConsumerInfo })

	previous := &nats.Subscription{}
	fresh := &nats.Subscription{}
	require.NotSame(t, previous, fresh)

	var calls atomic.Int32
	revocationConsumerInfoFunc = func(*nats.Subscription) (*nats.ConsumerInfo, error) {
		calls.Add(1)
		return nil, errors.New("unexpected consumer info call")
	}

	h := &Hub{
		Logger:                     slog.New(slog.NewTextHandler(io.Discard, nil)),
		revocationWatchdogInterval: 3 * time.Second,
		revocationConnected:        func(*nats.Conn) bool { return false },
		revocationSub:              fresh,
	}
	h.revocationCatchingUp.Store(false)

	lastReason := ""
	delay := h.checkRevocationCatchUp(context.Background(), previous, &lastReason)

	assert.Equal(t, revocationCatchUpPollInterval, delay)
	assert.Zero(t, calls.Load())
	assert.False(t, h.revocationCatchingUp.Load())
	assert.Equal(t, "", lastReason)
}
