package middleware

import (
	"bytes"
	"context"
	"errors"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"
	"github.com/gin-gonic/gin"
	"github.com/redis/go-redis/v9"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

var fastReconnect = ReconnectPolicy{Base: time.Millisecond, Max: 5 * time.Millisecond}

func discardLogger() *slog.Logger { return slog.New(slog.DiscardHandler) }

func TestReconnectPolicyDelayGrowsAndIsCapped(t *testing.T) {
	policy := ReconnectPolicy{Base: 100 * time.Millisecond, Max: 400 * time.Millisecond}

	// Jitter keeps each delay within 75%-125% of the nominal value.
	for attempt, nominal := range map[int]time.Duration{
		1: 100 * time.Millisecond,
		2: 200 * time.Millisecond,
		3: 400 * time.Millisecond,
		9: 400 * time.Millisecond,
	} {
		delay := policy.delay(attempt)
		assert.GreaterOrEqual(t, delay, nominal*75/100, "attempt %d", attempt)
		assert.LessOrEqual(t, delay, nominal*125/100, "attempt %d", attempt)
	}
}

func TestReconnectRedisInstallsTheClientAfterFailedAttempts(t *testing.T) {
	mr := miniredis.RunT(t)
	var dials atomic.Int32
	var installed *redis.Client

	ReconnectRedis(t.Context(), discardLogger(), "test", fastReconnect,
		func(ctx context.Context) (*redis.Client, error) {
			if dials.Add(1) < 3 {
				return nil, errors.New("synthetic dial failure")
			}
			return dialRateLimitRedis(ctx, "redis://"+mr.Addr())
		},
		func(client *redis.Client) { installed = client })

	require.NotNil(t, installed)
	t.Cleanup(func() { _ = installed.Close() })
	assert.Equal(t, int32(3), dials.Load())
	assert.NoError(t, installed.Ping(t.Context()).Err())
}

func TestReconnectRedisStopsWhenTheContextEndsBeforeAnAttempt(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	dialed := false

	ReconnectRedis(ctx, discardLogger(), "test", ReconnectPolicy{Base: time.Hour, Max: time.Hour},
		func(context.Context) (*redis.Client, error) { dialed = true; return nil, errors.New("unused") },
		func(*redis.Client) { t.Fatal("must not install after the context ended") })

	assert.False(t, dialed)
}

func TestReconnectRedisClosesAClientThatConnectsDuringShutdown(t *testing.T) {
	mr := miniredis.RunT(t)
	ctx, cancel := context.WithCancel(t.Context())
	var logs bytes.Buffer
	var opened *redis.Client

	ReconnectRedis(ctx, slog.New(slog.NewTextHandler(&logs, nil)), "test", fastReconnect,
		func(dialCtx context.Context) (*redis.Client, error) {
			client, err := dialRateLimitRedis(dialCtx, "redis://"+mr.Addr())
			opened = client
			cancel() // shutdown begins while the dial was in flight
			return client, err
		},
		func(*redis.Client) { t.Fatal("must not install after the context ended") })

	require.NotNil(t, opened)
	assert.ErrorContains(t, opened.Ping(t.Context()).Err(), "closed")
	assert.NotContains(t, logs.String(), "failed to close")
}

func TestReconnectRedisReportsAFailedCloseDuringShutdown(t *testing.T) {
	mr := miniredis.RunT(t)
	ctx, cancel := context.WithCancel(t.Context())
	var logs bytes.Buffer

	ReconnectRedis(ctx, slog.New(slog.NewTextHandler(&logs, nil)), "test", fastReconnect,
		func(dialCtx context.Context) (*redis.Client, error) {
			client, err := dialRateLimitRedis(dialCtx, "redis://"+mr.Addr())
			require.NoError(t, err)
			require.NoError(t, client.Close()) // a second Close fails
			cancel()
			return client, nil
		},
		func(*redis.Client) { t.Fatal("must not install after the context ended") })

	assert.Contains(t, logs.String(), "failed to close Redis client opened during shutdown")
}

// freeAddr returns a loopback address that nothing listens on yet.
func freeAddr(t *testing.T) string {
	t.Helper()
	listener, err := (&net.ListenConfig{}).Listen(t.Context(), "tcp", "127.0.0.1:0")
	require.NoError(t, err)
	addr := listener.Addr().String()
	require.NoError(t, listener.Close())
	return addr
}

func TestRateLimiterRecoversWhenRedisComesUpAfterStartup(t *testing.T) {
	gin.SetMode(gin.TestMode)
	addr := freeAddr(t)
	redisURL := "redis://" + addr

	_, err := NewRateLimiter(t.Context(), redisURL, 100, 200)
	require.Error(t, err)
	limiter := NewFallbackRateLimiter()
	require.True(t, limiter.Degraded())

	connected := make(chan *redis.Client, 1)
	require.NoError(t, limiter.RecoverRedis(t.Context(), discardLogger(), redisURL, 7, 9, fastReconnect,
		func(client *redis.Client) { connected <- client }))
	t.Cleanup(func() { assert.NoError(t, limiter.Close()) })

	time.Sleep(20 * time.Millisecond)
	assert.True(t, limiter.Degraded(), "still degraded while Redis is down")

	mr := miniredis.NewMiniRedis()
	require.NoError(t, mr.StartAddr(addr))
	t.Cleanup(mr.Close)

	select {
	case client := <-connected:
		assert.Same(t, client, limiter.GetClient())
	case <-time.After(5 * time.Second):
		t.Fatal("rate limiter did not reconnect")
	}
	assert.False(t, limiter.Degraded())

	router := gin.New()
	router.Use(limiter.Middleware(t.Context()))
	router.GET("/x", func(c *gin.Context) { c.Status(http.StatusNoContent) })
	recorder := httptest.NewRecorder()
	router.ServeHTTP(recorder, httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/x", nil))
	assert.Equal(t, http.StatusNoContent, recorder.Code)
	assert.Equal(t, "7", recorder.Header().Get("RateLimit-Limit"), "the Redis limiter, not the fallback, answered")
}

func TestRateLimiterRecoverRedisRejectsAnInvalidURL(t *testing.T) {
	limiter := NewFallbackRateLimiter()

	err := limiter.RecoverRedis(t.Context(), discardLogger(), "not-a-redis-url", 1, 1, fastReconnect, func(*redis.Client) {})

	require.Error(t, err)
	assert.True(t, limiter.Degraded())
	assert.NoError(t, limiter.Close())
}

func TestRateLimiterRecoverRedisAfterCloseDoesNothing(t *testing.T) {
	limiter := NewFallbackRateLimiter()
	require.NoError(t, limiter.Close())

	err := limiter.RecoverRedis(t.Context(), discardLogger(), "redis://"+freeAddr(t), 1, 1, fastReconnect,
		func(*redis.Client) { t.Fatal("a closed limiter must not reconnect") })

	require.NoError(t, err)
	assert.True(t, limiter.Degraded())
}

func TestRateLimiterCloseStopsPendingRecovery(t *testing.T) {
	limiter := NewFallbackRateLimiter()
	require.NoError(t, limiter.RecoverRedis(t.Context(), discardLogger(), "redis://"+freeAddr(t), 1, 1,
		ReconnectPolicy{Base: time.Hour, Max: time.Hour}, func(*redis.Client) {}))

	done := make(chan error, 1)
	go func() { done <- limiter.Close() }()

	select {
	case err := <-done:
		assert.NoError(t, err)
	case <-time.After(5 * time.Second):
		t.Fatal("Close did not stop the recovery goroutine")
	}
}

func TestJWTMiddlewareConnectsTheRevocationStoreAfterStartup(t *testing.T) {
	gin.SetMode(gin.TestMode)
	m := NewJWTMiddlewareWithConfig(testSecret, "", nil, DefaultL1CacheConfig())
	require.False(t, m.RevocationStoreAvailable())
	valid, deny, err := m.verifySession(t.Context(), "session-1", true)
	assert.False(t, valid)
	assert.True(t, deny, "required authentication fails closed without the store")
	assert.ErrorIs(t, err, errRevocationStoreUnavailable)

	mr := miniredis.RunT(t)
	require.NoError(t, mr.Set("revoked:jti:session-2", "1"))
	client, err := dialRateLimitRedis(t.Context(), "redis://"+mr.Addr())
	require.NoError(t, err)
	t.Cleanup(func() { _ = client.Close() })
	ctx, cancel := context.WithCancel(t.Context())

	m.InstallRevocationClient(ctx, client)

	assert.True(t, m.RevocationStoreAvailable())
	_, hit := m.l1cache.Get("revoked:jti:session-2")
	assert.True(t, hit, "installing warms the revoked-session cache")
	cancel()
	m.Wait()
}
