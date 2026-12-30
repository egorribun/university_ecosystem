package middleware

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"
	"github.com/gin-gonic/gin"
	"github.com/go-redis/redis_rate/v10"
	"github.com/prometheus/client_golang/prometheus/testutil"
	"github.com/redis/go-redis/v9"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestRateLimiter_CircuitBreakerFailsFastDuringRedisOutage(t *testing.T) {
	gin.SetMode(gin.TestMode)

	// Accept TCP connections but never respond so each Redis attempt pays the full
	// 50ms timeout unless the circuit breaker skips Redis after tripping.
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	require.NoError(t, err)
	t.Cleanup(func() { _ = ln.Close() })
	go func() {
		for {
			conn, acceptErr := ln.Accept()
			if acceptErr != nil {
				return
			}
			t.Cleanup(func() { _ = conn.Close() })
		}
	}()

	redisClient := redis.NewClient(&redis.Options{
		Addr:        ln.Addr().String(),
		MaxRetries:  0,
		DialTimeout: 50 * time.Millisecond,
		ReadTimeout: 50 * time.Millisecond,
	})
	rl := &RateLimiter{
		client:           redisClient,
		limiter:          redis_rate.NewLimiter(redisClient),
		rps:              10,
		burst:            10,
		fallbackCounters: make(map[string]*fallbackEntry),
		fallbackLimit:    20,
		fallbackWindow:   60,
	}
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(func() {
		cancel()
		assert.NoError(t, rl.Close())
	})

	router := gin.New()
	router.GET("/probe", rl.Middleware(ctx), func(c *gin.Context) {
		c.Status(http.StatusOK)
	})

	// First 3 requests trip the Redis circuit breaker.
	for range 3 {
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/probe", nil))
		require.Equal(t, http.StatusOK, rec.Code)
	}

	// Subsequent requests during cooldown must fail fast to in-memory fallback
	// rather than paying 50ms per request (10 * 50ms = 500ms without breaker).
	start := time.Now()
	for range 10 {
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/probe", nil))
		require.Equal(t, http.StatusOK, rec.Code)
	}
	elapsed := time.Since(start)
	require.Less(t, elapsed, 150*time.Millisecond, "circuit breaker must skip Redis timeouts during outage cooldown (took %v)", elapsed)
}

func TestRateLimiter_HealthExemptionRequiresGetOrHeadExactPaths(t *testing.T) {
	gin.SetMode(gin.TestMode)

	for _, tc := range []struct {
		method string
		path   string
		exempt bool
	}{
		{http.MethodGet, "/health", true},
		{http.MethodHead, "/health", true},
		{http.MethodGet, "/health/ready", true},
		{http.MethodHead, "/health/ready", true},
		{http.MethodGet, "/health/live", true},
		{http.MethodHead, "/health/live", true},
		{http.MethodPost, "/health", false},
		{http.MethodPost, "/health/ready", false},
		{http.MethodGet, "/health/custom", false},
		{http.MethodGet, "/readiness", false},
		{http.MethodGet, "/metrics", false},
	} {
		t.Run(tc.method+" "+tc.path, func(t *testing.T) {
			ctx, cancel := context.WithCancel(context.Background())
			rl := NewFallbackRateLimiter()
			t.Cleanup(func() {
				cancel()
				assert.NoError(t, rl.Close())
			})
			router := gin.New()
			router.Use(rl.Middleware(ctx))
			router.NoRoute(func(c *gin.Context) { c.Status(http.StatusOK) })

			var last int
			for range 4 {
				rec := httptest.NewRecorder()
				router.ServeHTTP(rec, httptest.NewRequestWithContext(t.Context(), tc.method, tc.path, nil))
				last = rec.Code
			}
			if tc.exempt {
				assert.Equal(t, http.StatusOK, last)
			} else {
				assert.Equal(t, http.StatusTooManyRequests, last)
			}
		})
	}
}

func TestXFetch_FreshEntryHasZeroFalseMissesAndNoCryptoRandSyscall(t *testing.T) {
	var cryptoCalls atomic.Int64
	oldRead := cryptoRandReadFunc
	cryptoRandReadFunc = func(b []byte) (int, error) {
		cryptoCalls.Add(1)
		return oldRead(b)
	}
	t.Cleanup(func() { cryptoRandReadFunc = oldRead })

	m := NewJWTMiddlewareWithConfig("secret", "", nil, L1CacheConfig{MaxSize: 100, TTL: 30 * time.Second})
	m.l1cache.Add("revoked:jti:fresh", cacheEntry{exists: true, storedAt: time.Now()})

	for range 200 {
		exists, found := m.checkL1Cache("revoked:jti:fresh")
		require.True(t, found, "fresh 30s L1 entry must not suffer probabilistic false miss")
		require.True(t, exists)
	}
	require.Zero(t, cryptoCalls.Load(), "XFetch L1 hit path must not call crypto/rand.Read per hit")
}

func TestNewXFetchSeed_FallsBackOnCryptoReadError(t *testing.T) {
	oldRead := cryptoRandReadFunc
	t.Cleanup(func() { cryptoRandReadFunc = oldRead })
	cryptoRandReadFunc = func([]byte) (int, error) {
		return 0, errors.New("entropy unavailable")
	}
	assert.Equal(t, uint64(0x243f6a8885a308d3), newXFetchSeed())
}

func TestRateLimiter_CircuitBreakerRecoversAfterCooldown(t *testing.T) {
	gin.SetMode(gin.TestMode)
	mr := miniredis.RunT(t)
	rl, err := NewRateLimiter(context.Background(), "redis://"+mr.Addr(), 10, 10)
	require.NoError(t, err)
	t.Cleanup(func() { assert.NoError(t, rl.Close()) })

	// Simulate an open circuit using the constant threshold and cooldown, then
	// verify expiry lets a healthy Redis call reset the failure count and deadline.
	openedAt := time.Now().Add(-defaultRedisCBCooldown - time.Millisecond)
	for range defaultRedisCBThreshold {
		rl.recordRedisFailure(openedAt)
	}
	require.True(t, rl.isRedisCircuitOpen(openedAt))
	require.False(t, rl.isRedisCircuitOpen(time.Now()))

	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	router := gin.New()
	router.GET("/recover", rl.Middleware(ctx), func(c *gin.Context) { c.Status(http.StatusOK) })

	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/recover", nil))
	require.Equal(t, http.StatusOK, rec.Code)
	require.Equal(t, "10", rec.Header().Get("RateLimit-Limit"))
	require.Zero(t, rl.redisFailureCount.Load())
	require.Zero(t, rl.redisOpenUntil.Load())
}

// Regression: an unauthenticated client that cancels (or lets expire) its own
// requests must not trip the shared Redis circuit breaker and push every other
// client onto the 3 req / 60 s in-memory fallback.
func TestRateLimiter_ClientCancellationDoesNotTripRedisCircuitBreaker(t *testing.T) {
	gin.SetMode(gin.TestMode)

	for _, tc := range []struct {
		name       string
		requestCtx func(t *testing.T) context.Context
	}{
		{"canceled", func(t *testing.T) context.Context {
			ctx, cancel := context.WithCancel(t.Context())
			cancel()
			return ctx
		}},
		{"deadline exceeded", func(t *testing.T) context.Context {
			ctx, cancel := context.WithDeadline(t.Context(), time.Now().Add(-time.Second))
			t.Cleanup(cancel)
			return ctx
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			mr := miniredis.RunT(t)
			rl, err := NewRateLimiter(context.Background(), "redis://"+mr.Addr(), 100, 100)
			require.NoError(t, err)
			t.Cleanup(func() { assert.NoError(t, rl.Close()) })

			lifetime, cancelLifetime := context.WithCancel(context.Background())
			t.Cleanup(cancelLifetime)
			router := gin.New()
			router.GET("/probe", rl.Middleware(lifetime), func(c *gin.Context) { c.Status(http.StatusOK) })

			for range 2 * defaultRedisCBThreshold {
				req := httptest.NewRequestWithContext(tc.requestCtx(t), http.MethodGet, "/probe", nil)
				req.RemoteAddr = "198.51.100.9:1234"
				rec := httptest.NewRecorder()
				router.ServeHTTP(rec, req)
				require.Equal(t, "100", rec.Header().Get("RateLimit-Limit"),
					"a cancelled request is still rate-limited through Redis, not the fallback")
			}
			require.Zero(t, rl.redisFailureCount.Load(), "client cancellation is not a Redis failure")
			require.False(t, rl.isRedisCircuitOpen(time.Now()))

			req := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/probe", nil)
			req.RemoteAddr = "198.51.100.10:1234"
			rec := httptest.NewRecorder()
			router.ServeHTTP(rec, req)
			require.Equal(t, http.StatusOK, rec.Code)
			require.Equal(t, "100", rec.Header().Get("RateLimit-Limit"), "other clients keep the Redis limiter")
		})
	}
}

func TestJWTMiddleware_WaitAndBackoffResetAfterHealthySession(t *testing.T) {
	oldHealthy := revocationHealthySessionDuration
	revocationHealthySessionDuration = 20 * time.Millisecond
	t.Cleanup(func() { revocationHealthySessionDuration = oldHealthy })

	oldRand := cryptoRandReadFunc
	cryptoRandReadFunc = func(b []byte) (int, error) {
		clear(b)
		return len(b), nil
	}
	t.Cleanup(func() { cryptoRandReadFunc = oldRand })

	var logs bytes.Buffer
	previousLogger := slog.Default()
	slog.SetDefault(slog.New(slog.NewJSONHandler(&logs, &slog.HandlerOptions{Level: slog.LevelError})))
	t.Cleanup(func() { slog.SetDefault(previousLogger) })

	redisClient := redis.NewClient(&redis.Options{Addr: "127.0.0.1:1"})
	t.Cleanup(func() { _ = redisClient.Close() })

	m := NewJWTMiddlewareWithConfig("secret", "", redisClient, DefaultL1CacheConfig())
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	var calls atomic.Int32
	starts := make([]time.Time, 4)
	ends := make([]time.Time, 4)
	m.listenOnceFunc = func(c context.Context) {
		idx := int(calls.Add(1)) - 1
		if idx < len(starts) {
			starts[idx] = time.Now()
		}
		switch idx {
		case 0, 1:
			// Quick failures grow exponential backoff from 750ms to 1.5s.
			ends[idx] = time.Now()
			return
		case 2:
			// Healthy session exceeds revocationHealthySessionDuration, resetting backoff.
			timer := time.NewTimer(40 * time.Millisecond)
			select {
			case <-timer.C:
			case <-c.Done():
				timer.Stop()
			}
			ends[idx] = time.Now()
			return
		default:
			cancel()
			<-c.Done()
		}
	}

	m.ListenForRevocations(ctx)

	done := make(chan struct{})
	go func() {
		m.Wait()
		close(done)
	}()

	select {
	case <-done:
	case <-time.After(8 * time.Second):
		cancel()
		t.Fatal("JWTMiddleware.Wait() did not return after cancellation")
	}
	require.Equal(t, int32(4), calls.Load())

	gap1 := starts[1].Sub(ends[0])
	gap2 := starts[2].Sub(ends[1])
	gap3 := starts[3].Sub(ends[2])
	assert.Greater(t, gap2, gap1, "backoff must grow across consecutive quick failures (gap1=%v, gap2=%v)", gap1, gap2)
	assert.Less(t, gap3, gap2, "backoff must reset after a healthy session (gap2=%v, gap3=%v)", gap2, gap3)
	assert.Less(t, gap3, 2*time.Second, "reset backoff must return to initial delay (gap3=%v)", gap3)

	type disconnectRecord struct {
		Event   string  `json:"event"`
		Attempt float64 `json:"attempt"`
		Backoff string  `json:"backoff"`
	}
	var events []disconnectRecord
	for _, line := range strings.Split(strings.TrimSpace(logs.String()), "\n") {
		if line == "" {
			continue
		}
		var rec disconnectRecord
		if err := json.Unmarshal([]byte(line), &rec); err == nil && rec.Event == "revocation_listener_disconnect" {
			events = append(events, rec)
		}
	}
	require.Len(t, events, 3)
	assert.Equal(t, float64(1), events[0].Attempt)
	assert.Equal(t, "750ms", events[0].Backoff)
	assert.Equal(t, float64(2), events[1].Attempt)
	assert.Equal(t, "1.5s", events[1].Backoff)
	assert.Equal(t, float64(1), events[2].Attempt)
	assert.Equal(t, "750ms", events[2].Backoff)
}

func TestL1CacheEvictions_IgnoresPurgeAndRemoveAndCountsCapacityEviction(t *testing.T) {
	t.Run("purge does not increment", func(t *testing.T) {
		m := NewJWTMiddlewareWithConfig("secret", "", nil, L1CacheConfig{MaxSize: 2, TTL: 30 * time.Second})
		m.l1cache.Add("revoked:jti:p1", cacheEntry{exists: true, storedAt: time.Now(), delta: defaultXFetchDelta})
		m.l1cache.Add("revoked:jti:p2", cacheEntry{exists: true, storedAt: time.Now(), delta: defaultXFetchDelta})

		before := testutil.ToFloat64(l1Evictions)
		m.l1cache.Purge()

		assert.Zero(t, m.l1cache.Len())
		assert.Zero(t, testutil.ToFloat64(l1Evictions)-before)
	})

	t.Run("explicit remove does not increment", func(t *testing.T) {
		mr := miniredis.RunT(t)
		client := redis.NewClient(&redis.Options{Addr: mr.Addr()})
		t.Cleanup(func() { _ = client.Close() })

		m := NewJWTMiddlewareWithConfig("secret", "", client, L1CacheConfig{MaxSize: 2, TTL: 30 * time.Second})
		m.l1cache.Add("revoked:jti:neg", cacheEntry{exists: false, storedAt: time.Now(), delta: defaultXFetchDelta})
		require.NoError(t, mr.Set("revoked:jti:rm", "1"))
		exists, err := m.checkSessionInRedis(t.Context(), "revoked:jti:rm")
		require.NoError(t, err)
		require.True(t, exists)
		mr.Del("revoked:jti:rm")

		before := testutil.ToFloat64(l1Evictions)
		negExists, negFound := m.checkL1Cache("revoked:jti:neg")
		assert.False(t, negExists)
		assert.False(t, negFound)
		rmExists, rmErr := m.checkSessionInRedis(t.Context(), "revoked:jti:rm")
		require.NoError(t, rmErr)
		assert.False(t, rmExists)

		assert.Zero(t, m.l1cache.Len())
		assert.Zero(t, testutil.ToFloat64(l1Evictions)-before)
	})

	t.Run("capacity eviction increments metric", func(t *testing.T) {
		mr := miniredis.RunT(t)
		for _, key := range []string{"revoked:jti:k1", "revoked:jti:k2", "revoked:jti:k3"} {
			require.NoError(t, mr.Set(key, "1"))
		}
		client := redis.NewClient(&redis.Options{Addr: mr.Addr()})
		t.Cleanup(func() { _ = client.Close() })

		m := NewJWTMiddlewareWithConfig("secret", "", client, L1CacheConfig{MaxSize: 2, TTL: 30 * time.Second})
		beforeWarm := testutil.ToFloat64(l1Evictions)
		m.WarmL1Cache(t.Context())

		assert.Equal(t, 2, m.l1cache.Len())
		assert.Equal(t, float64(1), testutil.ToFloat64(l1Evictions)-beforeWarm)

		require.NoError(t, mr.Set("revoked:jti:k4", "1"))
		beforeRedis := testutil.ToFloat64(l1Evictions)
		exists, err := m.checkSessionInRedis(t.Context(), "revoked:jti:k4")
		require.NoError(t, err)
		assert.True(t, exists)
		assert.Equal(t, 2, m.l1cache.Len())
		assert.Equal(t, float64(1), testutil.ToFloat64(l1Evictions)-beforeRedis)
	})
}
