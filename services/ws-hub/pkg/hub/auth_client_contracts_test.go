package hub

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	lru "github.com/hashicorp/golang-lru/v2"
	"github.com/prometheus/client_golang/prometheus/testutil"
	"github.com/sony/gobreaker/v2"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestNewInternalAPIAuthClientUsesLiteralCacheCapacity(t *testing.T) {
	original := newAuthLRUFunc
	t.Cleanup(func() { newAuthLRUFunc = original })
	var gotSize int
	newAuthLRUFunc = func(size int, onEvict func(string, cacheEntry)) (*lru.Cache[string, cacheEntry], error) {
		gotSize = size
		return lru.NewWithEvict(size, onEvict)
	}

	client, err := NewInternalAPIAuthClientWithToken("http://auth.test", "", nil)
	require.NoError(t, err)
	require.NotNil(t, client)
	assert.Equal(t, 100_000, gotSize)
}

func TestAwaitRoomInvalidationsUsesTwoSecondBarrierLimit(t *testing.T) {
	client := mustNewTestAuthClient(t, "http://unused.invalid", "", nil)
	key := rdUser + ":" + rdRoom
	client.invalidations = map[string]int{key: 1}
	var remaining time.Duration
	client.barrierWait = func(ctx context.Context, _ <-chan struct{}) bool {
		limit, ok := ctx.Deadline()
		require.True(t, ok)
		remaining = time.Until(limit)
		delete(client.invalidations, key)
		return true
	}

	require.True(t, client.awaitRoomInvalidations(context.Background(), rdUser, key))
	assert.Greater(t, remaining, time.Second)
	assert.LessOrEqual(t, remaining, 2*time.Second)
}

func TestJitteredAuthRetryDelaySpansBothQuartersOfUpperHalf(t *testing.T) {
	const step = 100 * time.Millisecond
	minWait := step
	var maxWait time.Duration
	for range 200 {
		wait := jitteredAuthRetryDelay(step)
		require.GreaterOrEqual(t, wait, step/2)
		require.LessOrEqual(t, wait, step)
		if wait < minWait {
			minWait = wait
		}
		if wait > maxWait {
			maxWait = wait
		}
	}

	assert.Less(t, minWait, step*3/4)
	assert.Greater(t, maxWait, step*3/4)
}

func TestWaitForRoomBarrierReturnsContextResultDeterministically(t *testing.T) {
	closed := make(chan struct{})
	close(closed)
	assert.True(t, waitForRoomBarrier(context.Background(), closed))

	canceled, cancel := context.WithCancel(context.Background())
	cancel()
	assert.False(t, waitForRoomBarrier(canceled, make(chan struct{})))
}

func TestAuthClientCircuitBreakerTripsOnDeadlineExceeded(t *testing.T) {
	original := authHTTPDoFunc
	t.Cleanup(func() { authHTTPDoFunc = original })
	authHTTPDoFunc = func(*http.Client, *http.Request) (*http.Response, error) {
		return nil, context.DeadlineExceeded
	}
	client := mustNewTestAuthClient(t, "http://auth.test", "", nil)

	for range 11 {
		allowed, err := client.doRequestWithBreakerResult(context.Background(), rdUser, rdRoom)
		assert.False(t, allowed)
		assert.ErrorIs(t, err, context.DeadlineExceeded)
	}
	assert.Equal(t, gobreaker.StateOpen, client.cb.State())
}

func TestInvalidationClearsClosedBarrierChannelForNextWait(t *testing.T) {
	mr, rc := newMiniredisClient(t)
	key := rdUser + ":" + rdRoom
	require.NoError(t, mr.Set("auth:perms:"+key, "1"))
	deleted1, release1 := make(chan struct{}), make(chan struct{})
	deleted2, release2 := make(chan struct{}), make(chan struct{})
	var once1, once2 sync.Once
	t.Cleanup(func() {
		once1.Do(func() { close(release1) })
		once2.Do(func() { close(release2) })
	})
	var deletes atomic.Int32
	rc.AddHook(targetedInvalidationDeleteHook{after: func() {
		if deletes.Add(1) == 1 {
			close(deleted1)
			<-release1
			return
		}
		close(deleted2)
		<-release2
	}})

	server, _ := backendAnswer(t, http.StatusOK)
	client := mustNewTestAuthClient(t, server.URL, "", rc)
	entered1, entered2 := make(chan struct{}), make(chan struct{})
	var enterOnce1, enterOnce2 sync.Once
	var waitRound atomic.Int32
	var reusedClosed atomic.Bool
	client.barrierWait = func(ctx context.Context, lifted <-chan struct{}) bool {
		if waitRound.Add(1) == 1 {
			enterOnce1.Do(func() { close(entered1) })
			return waitForRoomBarrier(ctx, lifted)
		}
		select {
		case <-lifted:
			reusedClosed.Store(true)
			enterOnce2.Do(func() { close(entered2) })
			return false
		default:
			enterOnce2.Do(func() { close(entered2) })
			return waitForRoomBarrier(ctx, lifted)
		}
	}

	inv1 := make(chan error, 1)
	go func() { inv1 <- client.invalidateRoomAuthorizationCache(context.Background(), rdUser, rdRoom) }()
	waitRoomMembershipSignal(t, deleted1, "first invalidation did not reach DEL")
	join1 := make(chan [2]bool, 1)
	go func() {
		allowed, unavailable := client.CheckRoomJoin(context.Background(), rdUser, rdRoom)
		join1 <- [2]bool{allowed, unavailable}
	}()
	waitRoomMembershipSignal(t, entered1, "first join did not wait on barrier")
	once1.Do(func() { close(release1) })
	require.NoError(t, <-inv1)
	require.Equal(t, [2]bool{true, false}, <-join1)

	client.cache.Remove(key)
	require.NoError(t, mr.Set("auth:perms:"+key, "1"))
	inv2 := make(chan error, 1)
	go func() { inv2 <- client.invalidateRoomAuthorizationCache(context.Background(), rdUser, rdRoom) }()
	waitRoomMembershipSignal(t, deleted2, "second invalidation did not reach DEL")
	join2 := make(chan [2]bool, 1)
	go func() {
		allowed, unavailable := client.CheckRoomJoin(context.Background(), rdUser, rdRoom)
		join2 <- [2]bool{allowed, unavailable}
	}()
	waitRoomMembershipSignal(t, entered2, "second join did not enter barrier wait")
	once2.Do(func() { close(release2) })
	require.NoError(t, <-inv2)
	require.Equal(t, [2]bool{true, false}, <-join2)
	assert.False(t, reusedClosed.Load(), "completed invalidation must clear the closed barrier channel")
}

func TestAuthClientDoRequestFormatsUnexpectedStatusErrors(t *testing.T) {
	var status atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(int(status.Load()))
	}))
	t.Cleanup(server.Close)
	client := mustNewTestAuthClient(t, server.URL, "unit-test-token", nil)
	refusals := AuthFailuresTotal.WithLabelValues("backend_token_rejected")

	for _, tc := range []struct {
		code       int
		wantErr    string
		wantMetric float64
	}{
		{code: http.StatusTooManyRequests, wantErr: "auth backend returned HTTP 429", wantMetric: 0},
		{code: http.StatusServiceUnavailable, wantErr: "auth backend returned HTTP 503", wantMetric: 0},
		{code: http.StatusUnauthorized, wantErr: "auth backend returned HTTP 401", wantMetric: 1},
	} {
		before := testutil.ToFloat64(refusals)
		status.Store(int32(tc.code))
		allowed, err := client.doRequest(context.Background(), rdUser, rdRoom)
		assert.False(t, allowed)
		assert.EqualError(t, err, tc.wantErr)
		assert.InDelta(t, before+tc.wantMetric, testutil.ToFloat64(refusals), 0)
	}
}

func TestCanJoinRoomDoesNotWaitOrRetryAfterInvalidation(t *testing.T) {
	t.Run("does not retry after invalidation retires lookup", func(t *testing.T) {
		var client *InternalAPIAuthClient
		var requests atomic.Int32
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if requests.Add(1) == 1 {
				assert.NoError(t, client.invalidateRoomAuthorizationCache(r.Context(), rdUser, rdRoom))
			}
			w.WriteHeader(http.StatusOK)
		}))
		t.Cleanup(server.Close)
		client = mustNewTestAuthClient(t, server.URL, "", nil)

		assert.False(t, client.CanJoinRoom(context.Background(), rdUser, rdRoom))
		assert.EqualValues(t, 1, requests.Load())
	})

	t.Run("does not wait on active invalidation barrier", func(t *testing.T) {
		client := mustNewTestAuthClient(t, "http://unused.invalid", "", nil)
		client.invalidations = map[string]int{rdUser + ":" + rdRoom: 1}
		var barrierCalled atomic.Bool
		client.barrierWait = func(context.Context, <-chan struct{}) bool {
			barrierCalled.Store(true)
			return false
		}

		assert.False(t, client.CanJoinRoom(context.Background(), rdUser, rdRoom))
		assert.False(t, barrierCalled.Load())
	})
}

func TestCheckRoomJoinSkipsBarrierWaitAfterFinalLookup(t *testing.T) {
	key := rdUser + ":" + rdRoom
	var client *InternalAPIAuthClient
	var requests atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		attempt := requests.Add(1)
		assert.NoError(t, client.invalidateRoomAuthorizationCache(r.Context(), rdUser, rdRoom))
		if attempt == maxRoomJoinLookups {
			client.genMu.Lock()
			if client.invalidations == nil {
				client.invalidations = make(map[string]int)
			}
			client.invalidations[key] = 1
			client.genMu.Unlock()
		}
		w.WriteHeader(http.StatusOK)
	}))
	t.Cleanup(server.Close)
	client = mustNewTestAuthClient(t, server.URL, "", nil)
	var waitCalls atomic.Int32
	client.barrierWait = func(context.Context, <-chan struct{}) bool {
		waitCalls.Add(1)
		client.genMu.Lock()
		delete(client.invalidations, key)
		client.genMu.Unlock()
		return true
	}

	allowed, unavailable := client.CheckRoomJoin(context.Background(), rdUser, rdRoom)

	assert.False(t, allowed)
	assert.True(t, unavailable)
	assert.EqualValues(t, 3, requests.Load())
	assert.Zero(t, waitCalls.Load())
}

func TestAwaitRoomInvalidationsStopsImmediatelyWhenBarrierWaitFails(t *testing.T) {
	client := mustNewTestAuthClient(t, "http://unused.invalid", "", nil)
	key := rdUser + ":" + rdRoom
	client.invalidations = map[string]int{key: 1}
	var waitCalls atomic.Int32
	client.barrierWait = func(context.Context, <-chan struct{}) bool {
		if waitCalls.Add(1) == 1 {
			return false
		}
		client.genMu.Lock()
		delete(client.invalidations, key)
		client.genMu.Unlock()
		return true
	}

	assert.False(t, client.awaitRoomInvalidations(context.Background(), rdUser, key))
	assert.EqualValues(t, 1, waitCalls.Load())
}

func TestRequestRoomAuthorizationPreservesValidAnswerAndDeadlineStatus(t *testing.T) {
	t.Run("successful backend answer survives concurrent cancellation", func(t *testing.T) {
		original := authHTTPDoFunc
		t.Cleanup(func() { authHTTPDoFunc = original })
		ctx, cancel := context.WithCancel(context.Background())
		authHTTPDoFunc = func(*http.Client, *http.Request) (*http.Response, error) {
			cancel()
			return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader(""))}, nil
		}
		client := mustNewTestAuthClient(t, "http://auth.test", "", nil)

		allowed, unavailable := client.CheckRoomJoin(ctx, rdUser, rdRoom)

		assert.True(t, allowed)
		assert.False(t, unavailable)
		entry, cached := client.cache.Get(rdUser + ":" + rdRoom)
		require.True(t, cached)
		assert.True(t, entry.allowed)
	})

	t.Run("caller deadline reports unavailable instead of refusal", func(t *testing.T) {
		client := mustNewTestAuthClient(t, "http://127.0.0.1:1", "", nil)
		expired, cancel := context.WithDeadline(context.Background(), time.Now().Add(-time.Second))
		defer cancel()

		allowed, unavailable := client.CheckRoomJoin(expired, rdUser, rdRoom)

		assert.False(t, allowed)
		assert.True(t, unavailable)
	})
}

func TestRequestBackendWithRetrySkipsWaitOnCanceledError(t *testing.T) {
	original := authHTTPDoFunc
	t.Cleanup(func() { authHTTPDoFunc = original })
	var attempts atomic.Int32
	authHTTPDoFunc = func(*http.Client, *http.Request) (*http.Response, error) {
		attempts.Add(1)
		return nil, context.Canceled
	}
	client := mustNewTestAuthClient(t, "http://auth.test", "", nil)
	var waits atomic.Int32
	client.retryWait = func(context.Context, time.Duration) error {
		waits.Add(1)
		return nil
	}

	allowed, err := client.requestBackendWithRetry(context.Background(), rdUser, rdRoom)

	assert.False(t, allowed)
	assert.ErrorIs(t, err, context.Canceled)
	assert.EqualValues(t, 1, attempts.Load())
	assert.Zero(t, waits.Load())
}

func TestAwaitRoomAuthorizationReturnsZeroTupleOnDoneChannel(t *testing.T) {
	client := mustNewTestAuthClient(t, "http://unused.invalid", "", nil)
	canceled, cancel := context.WithCancel(context.Background())
	cancel()
	flight := &call{done: make(chan struct{}), res: true, unavailable: true}

	allowed, unavailable, retired := client.awaitRoomAuthorization(canceled, rdUser, rdUser+":"+rdRoom, flight)

	assert.False(t, allowed)
	assert.False(t, unavailable)
	assert.False(t, retired)
}
