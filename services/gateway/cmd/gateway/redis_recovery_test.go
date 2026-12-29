package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"
	"github.com/redis/go-redis/v9"
	"github.com/redis/go-redis/v9/maintnotifications"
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

func setupHealthyRedisRouter(t *testing.T) (http.Handler, *miniredis.Miniredis, *miniredis.Miniredis) {
	t.Helper()
	rateLimitMR := miniredis.RunT(t)
	revocationMR := miniredis.RunT(t)
	cfg := &config.Config{
		BackendURL:             "http://127.0.0.1:1",
		WsHubURL:               "http://127.0.0.1:1",
		RedisURL:               "redis://" + rateLimitMR.Addr() + "/3",
		RevocationRedisURL:     "redis://" + revocationMR.Addr() + "/0",
		JWTSecret:              routeBranchJWTSecret,
		AllowedOrigins:         []string{"http://localhost"},
		RateLimitRPS:           100,
		RateLimitBurst:         200,
		FileProcessingDisabled: true,
	}
	lifecycle := &routerLifecycle{}
	t.Cleanup(func() { assert.NoError(t, lifecycle.Close()) })
	router, err := setupRouter(cfg, slog.New(slog.NewTextHandler(io.Discard, nil)), nil, nil, t.Context(), lifecycle)
	require.NoError(t, err)
	status, degraded := readinessBody(t, router)
	require.Equal(t, http.StatusOK, status)
	require.Empty(t, degraded)
	return router, rateLimitMR, revocationMR
}

func setReadinessClock(t *testing.T, start time.Time) func(time.Duration) {
	t.Helper()
	var mu sync.Mutex
	now := start
	hooksMu.Lock()
	original := readinessNowFunc
	readinessNowFunc = func() time.Time {
		mu.Lock()
		defer mu.Unlock()
		return now
	}
	hooksMu.Unlock()
	t.Cleanup(func() {
		hooksMu.Lock()
		readinessNowFunc = original
		hooksMu.Unlock()
	})
	return func(d time.Duration) {
		mu.Lock()
		defer mu.Unlock()
		now = now.Add(d)
	}
}

func TestReadiness_DegradesWhenRateLimitRedisStopsAfterStartup(t *testing.T) {
	advance := setReadinessClock(t, time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC))
	router, rateLimitMR, _ := setupHealthyRedisRouter(t)
	rateLimitMR.Close()

	advance(readinessRedisCacheTTL)
	status, degraded := readinessBody(t, router)
	assert.Equal(t, http.StatusServiceUnavailable, status)
	assert.Equal(t, []string{"rate_limit_redis"}, degraded)
}

func TestReadiness_DegradesWhenRevocationRedisStopsAfterStartup(t *testing.T) {
	advance := setReadinessClock(t, time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC))
	router, _, revocationMR := setupHealthyRedisRouter(t)
	revocationMR.Close()

	advance(readinessRedisCacheTTL)
	status, degraded := readinessBody(t, router)
	assert.Equal(t, http.StatusServiceUnavailable, status)
	assert.Equal(t, []string{"revocation_redis"}, degraded)
}

func TestRedisPingCache_NilTTLFailureAndRecovery(t *testing.T) {
	advance := setReadinessClock(t, time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC))
	var logs bytes.Buffer
	cache := &redisPingCache{
		logger: slog.New(slog.NewTextHandler(&logs, nil)),
		name:   "rate_limit_redis",
	}

	assert.False(t, cache.ping(t.Context(), nil))

	server := miniredis.NewMiniRedis()
	require.NoError(t, server.Start())
	addr := server.Addr()
	client := redis.NewClient(&redis.Options{Addr: addr})
	t.Cleanup(func() { _ = client.Close() })

	assert.True(t, cache.ping(t.Context(), client))
	server.Close()

	advance(readinessRedisCacheTTL - time.Millisecond)
	assert.True(t, cache.ping(t.Context(), client))
	assert.Empty(t, logs.String())

	advance(time.Millisecond)
	assert.False(t, cache.ping(t.Context(), client))
	assert.Contains(t, logs.String(), "Readiness Redis ping failed")

	recoveredServer := miniredis.NewMiniRedis()
	require.NoError(t, recoveredServer.StartAddr(addr))
	t.Cleanup(recoveredServer.Close)

	advance(readinessRedisCacheTTL)
	assert.True(t, cache.ping(t.Context(), client))
	assert.Contains(t, logs.String(), "Readiness Redis ping recovered")
}

type blockingPingServer struct {
	addr        string
	pingCalls   atomic.Int64
	pingStarted chan struct{}
	releasePing chan struct{}
	releaseOnce sync.Once
	aborted     atomic.Bool
	abortFn     func()
}

func (s *blockingPingServer) release() {
	s.releaseOnce.Do(func() {
		close(s.releasePing)
	})
}

func (s *blockingPingServer) abort() {
	s.aborted.Store(true)
	s.abortFn()
}

func readRESPCommand(reader *bufio.Reader) (string, bool) {
	for {
		line, err := reader.ReadString('\n')
		if err != nil {
			return "", false
		}
		trimmed := strings.TrimRight(line, "\r\n")
		if trimmed == "" {
			continue
		}
		if !strings.HasPrefix(trimmed, "*") {
			fields := strings.Fields(trimmed)
			if len(fields) == 0 {
				continue
			}
			return strings.ToUpper(fields[0]), true
		}
		count, countErr := strconv.Atoi(trimmed[1:])
		if countErr != nil || count < 0 || count > 1024 {
			return "", false
		}
		var firstArg string
		for i := range count {
			header, headerErr := reader.ReadString('\n')
			if headerErr != nil {
				return "", false
			}
			header = strings.TrimRight(header, "\r\n")
			if !strings.HasPrefix(header, "$") {
				return "", false
			}
			bulkLen, bulkErr := strconv.Atoi(header[1:])
			if bulkErr != nil || bulkLen < -1 || bulkLen > 1<<20 {
				return "", false
			}
			if bulkLen == -1 {
				continue
			}
			buf := make([]byte, bulkLen+2)
			if _, readErr := io.ReadFull(reader, buf); readErr != nil {
				return "", false
			}
			if i == 0 {
				firstArg = string(buf[:bulkLen])
			}
		}
		if count == 0 {
			continue
		}
		return strings.ToUpper(firstArg), true
	}
}

func startBlockingPingServerAt(t *testing.T, addr string) *blockingPingServer {
	t.Helper()
	ln, err := (&net.ListenConfig{}).Listen(t.Context(), "tcp", addr)
	require.NoError(t, err)

	srv := &blockingPingServer{
		addr:        ln.Addr().String(),
		pingStarted: make(chan struct{}),
		releasePing: make(chan struct{}),
	}
	var (
		startedOnce sync.Once
		connsMu     sync.Mutex
		closing     bool
		conns       = make(map[net.Conn]struct{})
		wg          sync.WaitGroup
	)
	srv.abortFn = func() {
		connsMu.Lock()
		for conn := range conns {
			_ = conn.Close()
		}
		connsMu.Unlock()
		srv.release()
	}
	handleConn := func(conn net.Conn) {
		defer wg.Done()
		defer func() {
			connsMu.Lock()
			delete(conns, conn)
			connsMu.Unlock()
			_ = conn.Close()
		}()
		reader := bufio.NewReader(conn)
		for {
			cmd, ok := readRESPCommand(reader)
			if !ok {
				return
			}
			switch cmd {
			case "HELLO":
				if _, writeErr := conn.Write([]byte("-ERR unknown command 'HELLO'\r\n")); writeErr != nil {
					return
				}
			case "CLIENT":
				if _, writeErr := conn.Write([]byte("-ERR unknown command 'CLIENT'\r\n")); writeErr != nil {
					return
				}
			case "QUIT":
				_, _ = conn.Write([]byte("+OK\r\n"))
				return
			case "PING":
				srv.pingCalls.Add(1)
				startedOnce.Do(func() { close(srv.pingStarted) })
				<-srv.releasePing
				if srv.aborted.Load() {
					return
				}
				if _, writeErr := conn.Write([]byte("+PONG\r\n")); writeErr != nil {
					return
				}
			default:
				if _, writeErr := conn.Write([]byte("+OK\r\n")); writeErr != nil {
					return
				}
			}
		}
	}

	wg.Add(1)
	go func() {
		defer wg.Done()
		for {
			conn, acceptErr := ln.Accept()
			if acceptErr != nil {
				return
			}
			connsMu.Lock()
			if closing {
				connsMu.Unlock()
				_ = conn.Close()
				return
			}
			conns[conn] = struct{}{}
			wg.Add(1)
			connsMu.Unlock()
			go handleConn(conn)
		}
	}()

	t.Cleanup(func() {
		srv.release()
		_ = ln.Close()
		connsMu.Lock()
		closing = true
		for conn := range conns {
			_ = conn.Close()
		}
		connsMu.Unlock()
		wg.Wait()
	})
	return srv
}

func waitForChan(t *testing.T, ch <-chan struct{}, msg string) {
	t.Helper()
	timer := time.NewTimer(5 * time.Second)
	defer timer.Stop()
	select {
	case <-ch:
	case <-timer.C:
		t.Fatal(msg)
	}
}

func waitForBool(t *testing.T, ch <-chan bool, msg string) bool {
	t.Helper()
	timer := time.NewTimer(5 * time.Second)
	defer timer.Stop()
	select {
	case val := <-ch:
		return val
	case <-timer.C:
		t.Fatal(msg)
		return false
	}
}

func TestRedisPingCache_CoalescesConcurrentPingsAndUsesCompletionTimestamp(t *testing.T) {
	advance := setReadinessClock(t, time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC))
	nowCalled := make(chan struct{}, 8)
	hooksMu.Lock()
	baseNow := readinessNowFunc
	readinessNowFunc = func() time.Time {
		select {
		case nowCalled <- struct{}{}:
		default:
		}
		return baseNow()
	}
	hooksMu.Unlock()
	t.Cleanup(func() {
		hooksMu.Lock()
		readinessNowFunc = baseNow
		hooksMu.Unlock()
	})

	srv := startBlockingPingServerAt(t, "127.0.0.1:0")
	client := redis.NewClient(&redis.Options{
		Addr:                     srv.addr,
		Protocol:                 2,
		DisableIdentity:          true,
		MaintNotificationsConfig: &maintnotifications.Config{Mode: maintnotifications.ModeDisabled},
		MaxRetries:               -1,
	})
	t.Cleanup(func() { _ = client.Close() })

	var logs lockedBuffer
	cache := &redisPingCache{
		logger: slog.New(slog.NewTextHandler(&logs, nil)),
		name:   "rate_limit_redis",
	}

	firstRes := make(chan bool, 1)
	go func() {
		firstRes <- cache.ping(t.Context(), client)
	}()
	waitForChan(t, srv.pingStarted, "first ping did not reach fake Redis server")
	waitForChan(t, nowCalled, "first ping did not read readiness clock")

	secondRes := make(chan bool, 1)
	go func() {
		secondRes <- cache.ping(t.Context(), client)
	}()
	waitForChan(t, nowCalled, "second ping did not read readiness clock")

	waitCtx, cancelWait := context.WithCancel(t.Context())
	defer cancelWait()
	thirdRes := make(chan bool, 1)
	go func() {
		thirdRes <- cache.ping(waitCtx, client)
	}()
	waitForChan(t, nowCalled, "third waiter did not read readiness clock")
	cancelWait()
	assert.False(t, waitForBool(t, thirdRes, "canceled waiter did not return while first ping was blocked"))

	advance(2 * time.Second)
	srv.release()

	assert.True(t, waitForBool(t, firstRes, "first ping did not return"))
	assert.True(t, waitForBool(t, secondRes, "second ping did not return"))
	assert.Equal(t, int64(1), srv.pingCalls.Load())

	advance(readinessRedisCacheTTL - time.Second)
	assert.True(t, cache.ping(t.Context(), client))
	assert.Equal(t, int64(1), srv.pingCalls.Load())
}

func TestRedisPingCache_RespectsCallerCancellationWithoutPoisoningCache(t *testing.T) {
	advance := setReadinessClock(t, time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC))
	var logs lockedBuffer
	cache := &redisPingCache{
		logger: slog.New(slog.NewTextHandler(&logs, nil)),
		name:   "rate_limit_redis",
	}

	server := miniredis.NewMiniRedis()
	require.NoError(t, server.Start())
	miniredisClient := redis.NewClient(&redis.Options{
		Addr:                     server.Addr(),
		Protocol:                 2,
		DisableIdentity:          true,
		MaintNotificationsConfig: &maintnotifications.Config{Mode: maintnotifications.ModeDisabled},
	})

	assert.True(t, cache.ping(t.Context(), miniredisClient))

	canceledCtx, cancel := context.WithCancel(t.Context())
	cancel()
	assert.False(t, cache.ping(canceledCtx, miniredisClient))
	assert.Empty(t, logs.String())

	_ = miniredisClient.Close()
	server.Close()

	srv := startBlockingPingServerAt(t, "127.0.0.1:0")
	blockingClient := redis.NewClient(&redis.Options{
		Addr:                     srv.addr,
		Protocol:                 2,
		DisableIdentity:          true,
		MaintNotificationsConfig: &maintnotifications.Config{Mode: maintnotifications.ModeDisabled},
		MaxRetries:               -1,
	})
	t.Cleanup(func() { _ = blockingClient.Close() })

	var freshLogs lockedBuffer
	freshCache := &redisPingCache{
		logger: slog.New(slog.NewTextHandler(&freshLogs, nil)),
		name:   "rate_limit_redis",
	}
	assert.False(t, freshCache.ping(canceledCtx, blockingClient))
	assert.Empty(t, freshLogs.String())
	freshCache.mu.Lock()
	freshHasResult := freshCache.hasResult
	freshCache.mu.Unlock()
	assert.False(t, freshHasResult)

	advance(readinessRedisCacheTTL)
	pingCtx, cancelPing := context.WithCancel(t.Context())
	defer cancelPing()

	resCh := make(chan bool, 1)
	go func() {
		resCh <- cache.ping(pingCtx, blockingClient)
	}()

	waitForChan(t, srv.pingStarted, "refresh ping did not reach fake Redis server")
	cancelPing()
	srv.abort()
	assert.False(t, waitForBool(t, resCh, "canceled refresh ping did not return"))

	assert.NotContains(t, logs.String(), "Readiness Redis ping failed")
	cache.mu.Lock()
	hasResult := cache.hasResult
	healthy := cache.healthy
	inFlight := cache.inFlight
	cache.mu.Unlock()
	assert.True(t, hasResult)
	assert.True(t, healthy)
	assert.Nil(t, inFlight)
}
