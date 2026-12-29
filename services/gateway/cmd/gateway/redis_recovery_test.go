package main

import (
	"bytes"
	"encoding/json"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"github.com/university-ecosystem/gateway/internal/config"
	"github.com/university-ecosystem/gateway/middleware"
	"google.golang.org/grpc"
	"google.golang.org/grpc/credentials/insecure"
)

func fastRedisReconnect(t *testing.T) {
	t.Helper()
	original := redisReconnectPolicy
	redisReconnectPolicy = middleware.ReconnectPolicy{Base: time.Millisecond, Max: 5 * time.Millisecond}
	t.Cleanup(func() { redisReconnectPolicy = original })
}

func unusedLoopbackAddr(t *testing.T) string {
	t.Helper()
	listener, err := (&net.ListenConfig{}).Listen(t.Context(), "tcp", "127.0.0.1:0")
	require.NoError(t, err)
	addr := listener.Addr().String()
	require.NoError(t, listener.Close())
	return addr
}

func readinessBody(t *testing.T, handler http.Handler) (int, []string) {
	t.Helper()
	recorder := httptest.NewRecorder()
	handler.ServeHTTP(recorder, httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/health/ready", nil))
	var body struct {
		Degraded []string `json:"degraded"`
	}
	require.NoError(t, json.Unmarshal(recorder.Body.Bytes(), &body))
	return recorder.Code, body.Degraded
}

// A gateway that starts while both Redis stores are down must say so on
// /health/ready, then recover on its own once they answer: no restart.
func TestSetupRouter_RecoversFromRedisOutagesAtStartup(t *testing.T) {
	fastRedisReconnect(t)
	rateLimitAddr := unusedLoopbackAddr(t)
	revocationAddr := unusedLoopbackAddr(t)
	conn, err := grpc.NewClient("passthrough:///file-processor.invalid:50051", grpc.WithTransportCredentials(insecure.NewCredentials()))
	require.NoError(t, err)
	t.Cleanup(func() { _ = conn.Close() })

	cfg := &config.Config{
		BackendURL:         "http://127.0.0.1:1",
		WsHubURL:           "http://127.0.0.1:1",
		RedisURL:           "redis://" + rateLimitAddr + "/3",
		RevocationRedisURL: "redis://" + revocationAddr + "/0",
		JWTSecret:          routeBranchJWTSecret,
		AllowedOrigins:     []string{"http://localhost"},
		RateLimitRPS:       100,
		RateLimitBurst:     200,
	}
	lifecycle := &routerLifecycle{}
	router, err := setupRouter(cfg, slog.New(slog.NewTextHandler(io.Discard, nil)), conn, nil, t.Context(), lifecycle)
	require.NoError(t, err)

	status, degraded := readinessBody(t, router)
	assert.Equal(t, http.StatusServiceUnavailable, status)
	assert.Equal(t, []string{"rate_limit_redis", "revocation_redis"}, degraded)
	assert.False(t, lifecycle.jwtMiddleware.RevocationStoreAvailable())

	for _, addr := range []string{rateLimitAddr, revocationAddr} {
		server := miniredis.NewMiniRedis()
		require.NoError(t, server.StartAddr(addr))
		t.Cleanup(server.Close)
	}

	require.Eventually(t, func() bool {
		_, degraded := readinessBody(t, router)
		return len(degraded) == 0
	}, 5*time.Second, 10*time.Millisecond, "readiness must stop reporting degraded dependencies")
	assert.True(t, lifecycle.jwtMiddleware.RevocationStoreAvailable())
	assert.NoError(t, lifecycle.Close())
}

func TestSetupRouter_KeepsTheFallbackWhenTheRateLimitRedisURLIsInvalid(t *testing.T) {
	redisServer := miniredis.RunT(t)
	var logs bytes.Buffer
	cfg := &config.Config{
		BackendURL:         "http://127.0.0.1:1",
		WsHubURL:           "http://127.0.0.1:1",
		RedisURL:           "not-a-redis-url",
		RevocationRedisURL: "redis://" + redisServer.Addr() + "/0",
		JWTSecret:          routeBranchJWTSecret,
		AllowedOrigins:     []string{"http://localhost"},
		RateLimitRPS:       100,
		RateLimitBurst:     200,
	}
	lifecycle := &routerLifecycle{}
	t.Cleanup(func() { assert.NoError(t, lifecycle.Close()) })

	_, err := setupRouter(cfg, slog.New(slog.NewTextHandler(&logs, nil)), nil, nil, t.Context(), lifecycle)

	require.NoError(t, err)
	assert.True(t, lifecycle.rateLimiter.Degraded())
	assert.Contains(t, logs.String(), "Rate-limit Redis URL is invalid")
}
