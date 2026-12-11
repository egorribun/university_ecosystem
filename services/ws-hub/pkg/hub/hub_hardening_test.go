package hub

import (
	"context"
	"fmt"
	"io"
	"log/slog"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"github.com/university-ecosystem/ws-hub/pkg/config"
)

func TestWave2_GO008_CanonicalUUIDEnforced(t *testing.T) {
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

type wave2CloseCountingSession struct {
	Session
	closes atomic.Int32
}

func (s *wave2CloseCountingSession) Close() error {
	s.closes.Add(1)
	return nil
}

func TestWave2_GO010_HandleRegisterMaxClientsCancelsAndUsesCloseTransport(t *testing.T) {
	t.Parallel()

	h, err := NewHub(nil, slog.New(slog.NewTextHandler(io.Discard, nil)), nil, &config.Config{}, nil)
	require.NoError(t, err)
	t.Cleanup(h.Stop)

	h.maxClients = 1
	h.Clients["existing"] = &Client{ID: "existing", UserID: "user-existing"}

	connCtx, connCancel := context.WithCancel(context.Background())
	sess := &wave2CloseCountingSession{}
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

func TestWave2_GO012_DisconnectUserFencesSessionGateAndRevokedFlag(t *testing.T) {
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

func TestWave2_GO013_WSUpgradeRateLimiterBoundedCapacity(t *testing.T) {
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
