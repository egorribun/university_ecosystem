package hub

import (
	"context"
	"encoding/binary"
	"fmt"
	"io"
	"log/slog"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/prometheus/client_golang/prometheus/testutil"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"github.com/university-ecosystem/ws-hub/pkg/config"
)

func TestCanonicalUUIDEnforced(t *testing.T) {
	t.Parallel()

	assert.True(t, isValidUUID("550e8400-e29b-41d4-a716-446655440000"))
	assert.False(t, isValidUUID("550E8400-E29B-41D4-A716-446655440000"), "uppercase UUID alias must be rejected")
	assert.False(t, isValidUUID("{550e8400-e29b-41d4-a716-446655440000}"), "braced UUID alias must be rejected")
	assert.False(t, isValidUUID("urn:uuid:550e8400-e29b-41d4-a716-446655440000"), "urn:uuid alias must be rejected")

	h, err := NewHub(nil, slog.New(slog.NewTextHandler(io.Discard, nil)), nil, &config.Config{}, nil)
	require.NoError(t, err)
	t.Cleanup(h.Stop)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	client := &Client{
		ID:     "client-1",
		UserID: "550e8400-e29b-41d4-a716-446655440000",
		Hub:    h,
		Send:   make(chan []byte, 4),
		Rooms:  make(map[string]bool),
		ctx:    ctx,
	}
	upperRoom := "660E8400-E29B-41D4-A716-446655441111"
	h.mu.Lock()
	h.Rooms[upperRoom] = map[*Client]bool{client: true}
	h.mu.Unlock()

	client.sendAdmissionAck(ctx, upperRoom, strings.Repeat("a", 32))
	assert.Empty(t, client.Send, "sendAdmissionAck must reject non-canonical uppercase room UUID")
}

type closeCountingSession struct {
	Session
	closes atomic.Int32
}

func (s *closeCountingSession) Close() error {
	s.closes.Add(1)
	return nil
}

func TestHandleRegisterMaxClientsCancelsAndUsesCloseTransport(t *testing.T) {
	t.Parallel()

	h, err := NewHub(nil, slog.New(slog.NewTextHandler(io.Discard, nil)), nil, &config.Config{}, nil)
	require.NoError(t, err)
	t.Cleanup(h.Stop)

	h.maxClients = 1
	h.Clients["existing"] = &Client{ID: "existing", UserID: "user-existing"}

	connCtx, connCancel := context.WithCancel(context.Background())
	sess := &closeCountingSession{}
	client := &Client{
		ID:     "rejected",
		UserID: "user-rejected",
		Hub:    h,
		Conn:   sess,
		Send:   make(chan []byte, 1),
		ctx:    connCtx,
		cancel: connCancel,
	}

	h.handleRegister(context.Background(), client)

	assert.Error(t, connCtx.Err(), "maxClients rejection must cancel client connection context")
	assert.Equal(t, int32(1), sess.closes.Load(), "closeTransport must close transport once")
	client.closeTransport("deferred teardown")
	assert.Equal(t, int32(1), sess.closes.Load(), "transportCloseOnce must prevent double close")
}

func TestDisconnectUserFencesSessionGateAndRevokedFlag(t *testing.T) {
	t.Parallel()

	h, err := NewHub(nil, slog.New(slog.NewTextHandler(io.Discard, nil)), nil, &config.Config{}, nil)
	require.NoError(t, err)
	t.Cleanup(h.Stop)

	connCtx, connCancel := context.WithCancel(context.Background())
	defer connCancel()
	client := &Client{
		ID:     "conn-1",
		UserID: "user-fence",
		Hub:    h,
		Send:   make(chan []byte, 4),
		Rooms:  make(map[string]bool),
		ctx:    connCtx,
		cancel: connCancel,
	}
	h.mu.Lock()
	h.Clients[client.ID] = client
	h.indexClientLocked(client)
	h.mu.Unlock()

	client.sessionGate.Lock()
	done := make(chan struct{})
	go func() {
		defer close(done)
		h.DisconnectUser(client.UserID, 4401, "access_revoked")
	}()

	select {
	case <-done:
		client.sessionGate.Unlock()
		t.Fatal("DisconnectUser completed without waiting for client.sessionGate")
	case <-time.After(30 * time.Millisecond):
	}

	assert.False(t, client.sessionRevoked.Load(), "sessionRevoked must not flip before sessionGate is acquired")
	client.sessionGate.Unlock()

	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("DisconnectUser did not finish after releasing sessionGate")
	}

	assert.True(t, client.sessionRevoked.Load(), "DisconnectUser must mark sessionRevoked")
	client.transportCloseStateMu.Lock()
	reserved := client.controlCloseRequested
	code := client.controlCloseCode
	reason := client.controlCloseReason
	client.transportCloseStateMu.Unlock()
	assert.True(t, reserved, "DisconnectUser must reserve the control close frame")
	assert.Equal(t, 4401, code)
	assert.Equal(t, "access_revoked", reason)
}

type disconnectGateTestSession struct {
	Session
	mu        sync.Mutex
	closeCode int
	closed    chan struct{}
	closeOnce sync.Once
}

func newDisconnectGateTestSession() *disconnectGateTestSession {
	return &disconnectGateTestSession{closed: make(chan struct{})}
}

func (s *disconnectGateTestSession) SetWriteDeadline(time.Time) error { return nil }

func (s *disconnectGateTestSession) WriteMessage(messageType int, data []byte) error {
	if messageType == websocket.CloseMessage && len(data) >= 2 {
		s.mu.Lock()
		s.closeCode = int(binary.BigEndian.Uint16(data[:2]))
		s.mu.Unlock()
	}
	return nil
}

func (s *disconnectGateTestSession) Close() error {
	s.closeOnce.Do(func() { close(s.closed) })
	return nil
}

func (s *disconnectGateTestSession) recordedCloseCode() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.closeCode
}

func TestDisconnectIsolatesStalledSessionGate(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name     string
		wantCode int
		invoke   func(h *Hub, userID, jti string)
	}{
		{
			name:     "disconnectSessionsAfterSubscriptionLoss",
			wantCode: websocket.ClosePolicyViolation,
			invoke: func(h *Hub, _, _ string) {
				h.disconnectSessionsAfterSubscriptionLoss()
			},
		},
		{
			name:     "disconnectSessionContext",
			wantCode: 4401,
			invoke: func(h *Hub, _, jti string) {
				h.disconnectSessionContext(context.Background(), jti, 4401, "Session revoked")
			},
		},
		{
			name:     "DisconnectUser",
			wantCode: 4401,
			invoke: func(h *Hub, userID, _ string) {
				h.DisconnectUser(userID, 4401, "Access Revoked")
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()

			const userID = "user-isolated"
			const jti = "jti-isolated"

			h, err := NewHub(nil, slog.New(slog.NewTextHandler(io.Discard, nil)), nil, &config.Config{}, nil)
			require.NoError(t, err)
			t.Cleanup(h.Stop)

			stalledClients := make([]*Client, maxParallelClientCloses)
			h.mu.Lock()
			for i := range stalledClients {
				stalledCtx, stalledCancel := context.WithCancel(context.Background())
				t.Cleanup(stalledCancel)
				stalled := &Client{
					ID:         fmt.Sprintf("stalled-%d", i),
					UserID:     userID,
					SessionJTI: jti,
					Hub:        h,
					Conn:       newDisconnectGateTestSession(),
					Send:       make(chan []byte, 4),
					Rooms:      make(map[string]bool),
					ctx:        stalledCtx,
					cancel:     stalledCancel,
				}
				stalledClients[i] = stalled
				h.Clients[stalled.ID] = stalled
				h.indexClientLocked(stalled)
			}

			healthyCtx, healthyCancel := context.WithCancel(context.Background())
			defer healthyCancel()
			healthySess := newDisconnectGateTestSession()
			healthy := &Client{
				ID:         "healthy",
				UserID:     userID,
				SessionJTI: jti,
				Hub:        h,
				Conn:       healthySess,
				Send:       make(chan []byte, 4),
				Rooms:      make(map[string]bool),
				ctx:        healthyCtx,
				cancel:     healthyCancel,
			}
			h.Clients[healthy.ID] = healthy
			h.indexClientLocked(healthy)
			h.mu.Unlock()

			locked := make(chan struct{}, len(stalledClients))
			releaseStalled := make(chan struct{})
			helpersDone := make(chan struct{})
			var helpersWG sync.WaitGroup
			var releaseOnce sync.Once
			for _, stalled := range stalledClients {
				helpersWG.Add(1)
				go func() {
					defer helpersWG.Done()
					stalled.sessionGate.RLock()
					stalled.writeMu.Lock()
					locked <- struct{}{}
					<-releaseStalled
					stalled.writeMu.Unlock()
					stalled.sessionGate.RUnlock()
				}()
			}
			go func() {
				helpersWG.Wait()
				close(helpersDone)
			}()
			t.Cleanup(func() {
				releaseOnce.Do(func() { close(releaseStalled) })
				<-helpersDone
			})
			for range stalledClients {
				<-locked
			}

			done := make(chan struct{})
			go func() {
				defer close(done)
				tc.invoke(h, userID, jti)
			}()
			t.Cleanup(func() {
				releaseOnce.Do(func() { close(releaseStalled) })
				<-helpersDone
				<-done
			})

			select {
			case <-healthySess.closed:
			case <-time.After(500 * time.Millisecond):
				t.Fatal("disconnect stalled healthy peer while stalled clients held sessionGate and writeMu")
			}

			assert.True(t, healthy.sessionRevoked.Load(), "healthy peer must be fenced before transport close completes")
			assert.Error(t, healthy.ctx.Err(), "healthy peer context must be canceled")
			assert.Equal(t, tc.wantCode, healthySess.recordedCloseCode(), "healthy peer must receive the close code")

			releaseOnce.Do(func() { close(releaseStalled) })
			select {
			case <-done:
			case <-time.After(2 * time.Second):
				t.Fatal("disconnect did not complete after releasing stalled clients")
			}

			h.mu.RLock()
			defer h.mu.RUnlock()
			for _, stalled := range stalledClients {
				assert.True(t, stalled.sessionRevoked.Load(), "stalled client must be marked revoked once released")
				_, present := h.Clients[stalled.ID]
				assert.False(t, present, "stalled client must be unregistered after disconnect completes")
			}
		})
	}

	t.Run("writeMu_stalled_beyond_worker_cap", func(t *testing.T) {
		t.Parallel()

		const userID = "user-write-stalled"
		const jti = "jti-write-stalled"

		h, err := NewHub(nil, slog.New(slog.NewTextHandler(io.Discard, nil)), nil, &config.Config{}, nil)
		require.NoError(t, err)
		t.Cleanup(h.Stop)

		stalledClients := make([]*Client, maxParallelClientCloses)
		allClients := make([]*Client, 0, maxParallelClientCloses+1)
		h.mu.Lock()
		for i := range stalledClients {
			stalledCtx, stalledCancel := context.WithCancel(context.Background())
			t.Cleanup(stalledCancel)
			stalled := &Client{
				ID:         fmt.Sprintf("write-stalled-%d", i),
				UserID:     userID,
				SessionJTI: jti,
				Hub:        h,
				Conn:       newDisconnectGateTestSession(),
				Send:       make(chan []byte, 4),
				Rooms:      make(map[string]bool),
				ctx:        stalledCtx,
				cancel:     stalledCancel,
			}
			stalledClients[i] = stalled
			allClients = append(allClients, stalled)
			h.Clients[stalled.ID] = stalled
			h.indexClientLocked(stalled)
		}

		healthyCtx, healthyCancel := context.WithCancel(context.Background())
		defer healthyCancel()
		healthySess := newDisconnectGateTestSession()
		healthy := &Client{
			ID:         "write-healthy",
			UserID:     userID,
			SessionJTI: jti,
			Hub:        h,
			Conn:       healthySess,
			Send:       make(chan []byte, 4),
			Rooms:      make(map[string]bool),
			ctx:        healthyCtx,
			cancel:     healthyCancel,
		}
		allClients = append(allClients, healthy)
		h.Clients[healthy.ID] = healthy
		h.indexClientLocked(healthy)
		h.mu.Unlock()

		locked := make(chan struct{}, len(stalledClients))
		releaseStalled := make(chan struct{})
		helpersDone := make(chan struct{})
		var helpersWG sync.WaitGroup
		var releaseOnce sync.Once
		for _, stalled := range stalledClients {
			helpersWG.Add(1)
			go func() {
				defer helpersWG.Done()
				stalled.writeMu.Lock()
				locked <- struct{}{}
				<-releaseStalled
				stalled.writeMu.Unlock()
			}()
		}
		go func() {
			helpersWG.Wait()
			close(helpersDone)
		}()
		t.Cleanup(func() {
			releaseOnce.Do(func() { close(releaseStalled) })
			<-helpersDone
		})
		for range stalledClients {
			<-locked
		}

		done := make(chan struct{})
		go func() {
			defer close(done)
			h.disconnectSessionContext(context.Background(), jti, 4401, "Session revoked")
		}()
		t.Cleanup(func() {
			releaseOnce.Do(func() { close(releaseStalled) })
			<-helpersDone
			<-done
		})

		require.Eventually(t, func() bool {
			for _, client := range allClients {
				if !client.sessionRevoked.Load() || client.ctx.Err() == nil {
					return false
				}
			}
			return true
		}, 500*time.Millisecond, time.Millisecond, "all clients must be fenced and canceled even when writeMu saturates close workers")

		releaseOnce.Do(func() { close(releaseStalled) })
		select {
		case <-done:
		case <-time.After(2 * time.Second):
			t.Fatal("disconnect did not complete after releasing writeMu-stalled clients")
		}

		assert.Equal(t, 4401, healthySess.recordedCloseCode(), "healthy peer must receive close code 4401")
		h.mu.RLock()
		remaining := len(h.Clients)
		h.mu.RUnlock()
		assert.Zero(t, remaining, "all disconnected clients must be unregistered")
	})
}

func TestHandleRegisterIncrementsMaxClientsMetric(t *testing.T) {
	activeBefore := testutil.ToFloat64(ActiveConnections)
	t.Cleanup(func() { ActiveConnections.Set(activeBefore) })

	h, err := NewHub(nil, slog.New(slog.NewTextHandler(io.Discard, nil)), nil, &config.Config{MaxClients: 1}, nil)
	require.NoError(t, err)
	t.Cleanup(h.Stop)

	srv1, _ := newConnPair(t)
	first := newClientOn(h, srv1, "max-clients-1", "user-max-1")
	srv2, _ := newConnPair(t)
	second := newClientOn(h, srv2, "max-clients-2", "user-max-2")

	before := testutil.ToFloat64(AuthFailuresTotal.WithLabelValues("max_clients"))

	h.handleRegister(t.Context(), first)
	h.handleRegister(t.Context(), second)

	h.mu.RLock()
	_, firstPresent := h.Clients[first.ID]
	_, secondPresent := h.Clients[second.ID]
	h.mu.RUnlock()
	assert.True(t, firstPresent, "first client must be registered")
	assert.False(t, secondPresent, "second client must be rejected at capacity")
	assert.Equal(t, before+1, testutil.ToFloat64(AuthFailuresTotal.WithLabelValues("max_clients")))
}

func TestWSUpgradeRateLimiterBoundedCapacity(t *testing.T) {
	t.Parallel()

	defaultLimiter := &WSUpgradeRateLimiter{capacity: 2, ratePerSec: 0, idleTimeout: time.Minute}
	assert.Equal(t, defaultMaxWSUpgradeBuckets, defaultLimiter.effectiveMaxBuckets())

	limiter := &WSUpgradeRateLimiter{
		capacity:    2,
		ratePerSec:  0,
		idleTimeout: 10 * time.Millisecond,
		maxBuckets:  2,
	}

	setLastRefill := func(ip string, at time.Time) {
		t.Helper()
		raw, ok := limiter.buckets.Load(ip)
		require.True(t, ok, ip)
		bucket := raw.(*wsUpgradeBucket)
		bucket.mu.Lock()
		bucket.lastRefr = at
		bucket.mu.Unlock()
	}
	bucketsLen := func() int {
		n := 0
		limiter.buckets.Range(func(any, any) bool { n++; return true })
		return n
	}

	assert.True(t, limiter.Allow("10.0.0.1"))
	assert.True(t, limiter.Allow("10.0.0.2"))
	assert.True(t, limiter.Allow("10.0.0.2"))
	setLastRefill("10.0.0.1", time.Now().Add(-time.Second))
	assert.True(t, limiter.Allow("10.0.0.3"), "a full table must not lock out a new IP")
	assert.Equal(t, 2, bucketsLen(), "memory stays bounded at maxBuckets")
	assert.EqualValues(t, 2, limiter.bucketCount.Load())
	_, lruKept := limiter.buckets.Load("10.0.0.1")
	assert.False(t, lruKept, "the least recently used bucket is evicted")
	assert.False(t, limiter.Allow("10.0.0.2"), "a recently used bucket keeps its consumed budget")
	existing := limiter.createBucketFor("10.0.0.3")
	require.NotNil(t, existing)

	future := time.Now().Add(time.Minute)
	limiter.buckets.Range(func(k, v any) bool {
		limiter.expireBucket(k, v.(*wsUpgradeBucket), future)
		return true
	})
	assert.Zero(t, bucketsLen())
	assert.Zero(t, limiter.bucketCount.Load(), "GC keeps the bucket count exact")

	var wg sync.WaitGroup
	var admitted atomic.Int32
	for i := range 8 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if limiter.Allow(fmt.Sprintf("10.0.1.%d", i)) {
				admitted.Add(1)
			}
		}()
	}
	wg.Wait()
	assert.EqualValues(t, 8, admitted.Load(), "every new IP is admitted under concurrency")
	assert.Equal(t, 2, bucketsLen(), "capacity cap must hold under concurrency")
	assert.EqualValues(t, 2, limiter.bucketCount.Load())

	// A count that is ahead of the map (GC deleted entries but has not yet
	// decremented) finds nothing to evict and still admits the new IP.
	empty := &WSUpgradeRateLimiter{capacity: 1, idleTimeout: time.Minute, maxBuckets: 1}
	empty.bucketCount.Store(1)
	assert.True(t, empty.Allow("10.0.0.9"))
}

// The previous global cap rejected every new IP once 65,536 buckets existed.
// A retired bucket observed by a stale reader is replaced, not treated as a
// rejection, even when the replacement itself has to evict.
func TestWSUpgradeRateLimiter_EvictedBucketReaderRetriesWithFreshBucket(t *testing.T) {
	t.Parallel()

	limiter := &WSUpgradeRateLimiter{capacity: 1, idleTimeout: time.Minute, maxBuckets: 1}
	stale := limiter.bucketFor("10.0.0.1")
	require.True(t, limiter.Allow("10.0.0.2"), "new IP evicts the only bucket")
	assert.True(t, limiter.allowFromBucket("10.0.0.1", stale),
		"a reader holding the evicted bucket retries against a fresh one")
	assert.EqualValues(t, 1, limiter.bucketCount.Load())
}

func TestDisconnectClientsCancelsBeforeGateAndBoundsConcurrency(t *testing.T) {
	h, err := NewHub(nil, slog.New(slog.NewTextHandler(io.Discard, nil)), nil, &config.Config{}, nil)
	require.NoError(t, err)
	t.Cleanup(h.Stop)

	stalledCount := 2*maxParallelClientCloses + 8
	targets := make([]*Client, 0, stalledCount+1)
	stalled := make([]*Client, stalledCount)
	for i := range stalled {
		ctx, cancel := context.WithCancel(context.Background())
		t.Cleanup(cancel)
		client := &Client{
			ID:     fmt.Sprintf("cancel-stalled-%d", i),
			UserID: "user-bounded",
			Hub:    h,
			Conn:   newDisconnectGateTestSession(),
			Send:   make(chan []byte, 4),
			Rooms:  make(map[string]bool),
			ctx:    ctx,
			cancel: cancel,
		}
		stalled[i] = client
		targets = append(targets, client)
	}

	healthyCtx, healthyCancel := context.WithCancel(context.Background())
	defer healthyCancel()
	healthySess := newDisconnectGateTestSession()
	healthy := &Client{
		ID:     "cancel-healthy",
		UserID: "user-bounded",
		Hub:    h,
		Conn:   healthySess,
		Send:   make(chan []byte, 4),
		Rooms:  make(map[string]bool),
		ctx:    healthyCtx,
		cancel: healthyCancel,
	}
	targets = append(targets, healthy)

	locked := make(chan struct{}, stalledCount)
	release := make(chan struct{})
	var releaseOnce sync.Once
	var holdersWG sync.WaitGroup
	for _, client := range stalled {
		holdersWG.Add(1)
		go func() {
			defer holdersWG.Done()
			client.sessionGate.RLock()
			locked <- struct{}{}
			<-release
			client.sessionGate.RUnlock()
		}()
	}
	t.Cleanup(func() {
		releaseOnce.Do(func() { close(release) })
		holdersWG.Wait()
	})
	for range stalled {
		<-locked
	}

	baseline := testutil.ToFloat64(ActiveGoroutines)
	done := make(chan struct{})
	go func() {
		defer close(done)
		disconnectClients(targets, 4401, "Session revoked")
	}()
	t.Cleanup(func() {
		releaseOnce.Do(func() { close(release) })
		<-done
	})

	for _, client := range stalled {
		select {
		case <-client.ctx.Done():
		case <-time.After(500 * time.Millisecond):
			t.Fatal("stalled client context was not canceled before sessionGate.Lock")
		}
	}
	select {
	case <-healthySess.closed:
	case <-time.After(500 * time.Millisecond):
		t.Fatal("healthy peer did not close promptly while stalled clients held sessionGate")
	}
	delta := testutil.ToFloat64(ActiveGoroutines) - baseline
	assert.LessOrEqual(t, delta, float64(2*maxParallelClientCloses),
		"disconnectClients must bound fence and close workers")

	releaseOnce.Do(func() { close(release) })
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("disconnectClients did not finish after releasing stalled clients")
	}
	for _, client := range stalled {
		assert.True(t, client.sessionRevoked.Load())
	}
}
