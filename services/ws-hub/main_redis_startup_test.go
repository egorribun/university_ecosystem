package main

import (
	"bytes"
	"context"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/nats-io/nats.go"
	"github.com/redis/go-redis/v9"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"github.com/university-ecosystem/ws-hub/pkg/config"
	"github.com/university-ecosystem/ws-hub/pkg/hub"
)

// gatedBootstrap installs a fake retry schedule and an in-memory Redis behind a
// switch, so the bootstrap never opens a real port. The address in the
// configuration is never dialed.
func gatedBootstrap(t *testing.T) (*gatedRedis, *fakeRedisSchedule) {
	t.Helper()
	schedule := installFakeRedisSchedule(t)
	gate := newGatedRedis(t)
	gate.install(t)
	return gate, schedule
}

func countingCloseRedis(t *testing.T) *atomic.Int32 {
	t.Helper()
	var closes atomic.Int32
	old := closeRedisFunc
	t.Cleanup(func() { closeRedisFunc = old })
	closeRedisFunc = func(client *redis.Client) error {
		closes.Add(1)
		return client.Close()
	}
	return &closes
}

const unusedRedisAddr = "127.0.0.1:6379"

func TestInitRedis_ConnectsOnceRedisStartsDuringTheRetryWindow(t *testing.T) {
	gate, schedule := gatedBootstrap(t)
	schedule.onWait = func(call int) {
		if call == 1 {
			gate.up.Store(true)
		}
	}
	logger, logs := recordingLogger()
	closes := countingCloseRedis(t)

	rdb := initRedis(context.Background(), &config.Config{RedisURL: unusedRedisAddr}, logger)

	require.NotNil(t, rdb)
	t.Cleanup(func() { require.NoError(t, rdb.Close()) })
	require.NoError(t, rdb.Ping(context.Background()).Err())
	assert.Len(t, schedule.recordedWaits(), 1)
	assert.Contains(t, logs.String(), "Redis reachable after startup retries")
	assert.Contains(t, logs.String(), "Redis connected (L2 Cache enabled)")
	assert.NotContains(t, logs.String(), "keeping the client")
	assert.Zero(t, closes.Load(), "a connected client is handed to the caller, not closed")
}

func TestInitRedis_KeepsTheLiveClientWhenRedisIsStillDownAndReadinessRecovers(t *testing.T) {
	gate, schedule := gatedBootstrap(t)
	logger, logs := recordingLogger()
	closes := countingCloseRedis(t)

	rdb := initRedis(context.Background(), &config.Config{RedisURL: unusedRedisAddr}, logger)

	require.NotNil(t, rdb, "an unreachable Redis must not drop the client for the life of the process")
	t.Cleanup(func() { require.NoError(t, rdb.Close()) })
	assert.NotEmpty(t, schedule.recordedWaits(), "the startup retries ran before giving up")
	assert.Contains(t, logs.String(), "Redis is not reachable yet; keeping the client")
	assert.NotContains(t, logs.String(), "Redis connected (L2 Cache enabled)")
	assert.Zero(t, closes.Load(), "the kept client must not be closed")

	handler, readinessLogs := readinessHandlerFor(t, rdb)

	down := readinessResponse(handler)
	require.Equal(t, http.StatusServiceUnavailable, down.Code)
	assert.Contains(t, down.Body.String(), `"redis":"unhealthy"`)
	assert.NotContains(t, down.Body.String(), `"redis":"not configured"`)
	assert.NotContains(t, readinessLogs.String(), "Readiness Redis ping recovered")

	gate.up.Store(true)

	requireEventuallyReady(t, handler, "the same handler and client must turn ready once Redis answers, without a restart")
	assert.Equal(t, 1, strings.Count(readinessLogs.String(), "Readiness Redis ping recovered"), "recovery is logged once")
	assert.Contains(t, readinessLogs.String(), `"dependency":"redis"`)
}

// readinessHandlerFor builds the production readiness handler around the given
// L2 client with every other dependency healthy and the ping cache disabled, so
// each request reaches Redis.
func readinessHandlerFor(t *testing.T, rdb *redis.Client) (http.Handler, *bytes.Buffer) {
	t.Helper()
	revocationGate := newGatedRedis(t)
	revocationGate.up.Store(true)
	revocation := revocationGate.client(t, redis.Options{})

	oldNATS, oldJWKS, oldDraining, oldTTL := healthNATSConnectedFunc, healthJWKSReadyFunc, healthRevocationCatchingUpFunc, readinessRedisCacheTTL
	t.Cleanup(func() {
		healthNATSConnectedFunc, healthJWKSReadyFunc, healthRevocationCatchingUpFunc, readinessRedisCacheTTL = oldNATS, oldJWKS, oldDraining, oldTTL
	})
	healthNATSConnectedFunc = func(*nats.Conn) bool { return true }
	healthJWKSReadyFunc = func(*hub.Hub) bool { return true }
	healthRevocationCatchingUpFunc = func(*hub.Hub) bool { return false }
	readinessRedisCacheTTL = -time.Nanosecond
	logger, logs := recordingLogger()
	return newReadinessHandler(nil, logger, nil, rdb, revocation), logs
}

func readinessResponse(handler http.Handler) *httptest.ResponseRecorder {
	recorder := httptest.NewRecorder()
	handler.ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "/health/ready", nil))
	return recorder
}

func requireEventuallyReady(t *testing.T, handler http.Handler, message string) {
	t.Helper()
	require.Eventually(t, func() bool {
		recorder := readinessResponse(handler)
		return recorder.Code == http.StatusOK && strings.Contains(recorder.Body.String(), `"status":"ready"`)
	}, 10*time.Second, 50*time.Millisecond, message)
}

func TestInitRedis_DoesNotRetryAnInvalidConfiguration(t *testing.T) {
	_, schedule := gatedBootstrap(t)
	logger, logs := recordingLogger()

	assert.Nil(t, initRedis(context.Background(), &config.Config{RedisURL: "redis://%zz"}, logger))
	assert.Empty(t, schedule.recordedWaits(), "a configuration error is not a start-order problem")
	assert.Contains(t, logs.String(), "Redis configuration is invalid")
}

func TestInitRedis_KeepsTheClientWhenCredentialsAreRejectedAndRecoversOnceTheyMatch(t *testing.T) {
	gate, schedule := gatedBootstrap(t)
	gate.up.Store(true)
	gate.server.RequireAuth("the-server-side-value")
	const canary = "startup-log-canary"
	address := url.URL{Scheme: "redis", User: url.UserPassword("default", canary), Host: unusedRedisAddr, Path: "/0"}
	logger, logs := recordingLogger()
	closes := countingCloseRedis(t)

	rdb := initRedis(context.Background(), &config.Config{RedisURL: address.String()}, logger)

	require.NotNil(t, rdb, "a rotation in progress must not leave the process without its L2 client for good")
	t.Cleanup(func() { require.NoError(t, rdb.Close()) })
	assert.Empty(t, schedule.recordedWaits(), "no retry window for a rejected credential")
	assert.Zero(t, closes.Load(), "the kept client must not be closed")
	assert.Equal(t, 1, strings.Count(logs.String(), "Redis rejected the configured credentials; keeping the client"), "logged once")
	assert.Equal(t, 1, strings.Count(logs.String(), `"level":"ERROR"`))
	assert.NotContains(t, logs.String(), "Redis connected (L2 Cache enabled)")
	assert.NotContains(t, logs.String(), canary)

	handler, readinessLogs := readinessHandlerFor(t, rdb)
	down := readinessResponse(handler)
	require.Equal(t, http.StatusServiceUnavailable, down.Code)
	assert.Contains(t, down.Body.String(), `"redis":"unhealthy"`)
	assert.NotContains(t, down.Body.String(), `"redis":"not configured"`)

	// The secret store and the Redis server agree again, as at the end of a rolling
	// rotation: the next connection authenticates with the configured credentials.
	gate.server.RequireAuth(canary)

	requireEventuallyReady(t, handler, "the same handler and client must turn ready once the credentials match, without a restart")
	assert.Equal(t, 1, strings.Count(readinessLogs.String(), "Readiness Redis ping recovered"))
	require.NoError(t, rdb.Ping(context.Background()).Err())
}

func TestInitRedis_StartupLogsDoNotExposeConfiguredCredentials(t *testing.T) {
	gatedBootstrap(t)
	const canary = "startup-log-canary"
	address := url.URL{Scheme: "redis", User: url.UserPassword("default", canary), Host: unusedRedisAddr, Path: "/0"}
	logger, logs := recordingLogger()

	rdb := initRedis(context.Background(), &config.Config{RedisURL: address.String()}, logger)

	require.NotNil(t, rdb)
	t.Cleanup(func() { require.NoError(t, rdb.Close()) })
	assert.Contains(t, logs.String(), "Redis not reachable yet; retrying")
	assert.NotContains(t, logs.String(), canary)
}

func TestInitRevocationRedis_ConnectsOnceRedisStartsDuringTheRetryWindow(t *testing.T) {
	gate, schedule := gatedBootstrap(t)
	schedule.onWait = func(call int) {
		if call == 2 {
			gate.up.Store(true)
		}
	}
	logger, logs := recordingLogger()

	client, err := initRevocationRedis(context.Background(), &config.Config{RevocationRedisURL: "redis://" + unusedRedisAddr + "/0"}, logger)

	require.NoError(t, err)
	require.NotNil(t, client)
	t.Cleanup(func() { require.NoError(t, client.Close()) })
	require.NoError(t, client.Ping(context.Background()).Err())
	assert.Len(t, schedule.recordedWaits(), 2)
	assert.Contains(t, logs.String(), `"redis":"revocation_redis"`)
	assert.Contains(t, logs.String(), "Revocation Redis connected")
}

func TestInitRevocationRedis_FailsTheStartOnceTheRetryBudgetIsSpent(t *testing.T) {
	_, schedule := gatedBootstrap(t)
	closes := countingCloseRedis(t)

	client, err := initRevocationRedis(context.Background(), &config.Config{RevocationRedisURL: "redis://" + unusedRedisAddr + "/0"}, discardLogger())

	assert.Nil(t, client)
	require.ErrorContains(t, err, "connect revocation Redis")
	require.ErrorContains(t, err, "attempts")
	assert.NotEmpty(t, schedule.recordedWaits())
	assert.EqualValues(t, 1, closes.Load(), "the abandoned client is closed")
}

func TestInitRevocationRedis_RejectedCredentialsFailTheStartAtOnce(t *testing.T) {
	gate, schedule := gatedBootstrap(t)
	gate.up.Store(true)
	gate.server.RequireAuth("the-server-side-value")
	const canary = "revocation-log-canary"
	address := url.URL{Scheme: "redis", User: url.UserPassword("default", canary), Host: unusedRedisAddr, Path: "/0"}
	logger, logs := recordingLogger()
	closes := countingCloseRedis(t)

	client, err := initRevocationRedis(context.Background(), &config.Config{RevocationRedisURL: address.String()}, logger)

	assert.Nil(t, client)
	require.ErrorIs(t, err, errRedisRejected)
	require.ErrorContains(t, err, "connect revocation Redis")
	assert.Empty(t, schedule.recordedWaits(), "the 60 s window is not spent on a rejected credential")
	assert.EqualValues(t, 1, closes.Load())
	assert.NotContains(t, err.Error(), canary)
	assert.NotContains(t, logs.String(), canary)
	assert.Equal(t, 1, strings.Count(logs.String(), "Revocation Redis initialization failed"), "the exit reason is logged once")
	assert.Contains(t, logs.String(), `"level":"ERROR"`)
}

func TestInitRevocationRedis_ShutdownStopsTheRetryLoop(t *testing.T) {
	gatedBootstrap(t)
	ctx, cancel := context.WithCancel(context.Background())
	cancel()

	client, err := initRevocationRedis(ctx, &config.Config{RevocationRedisURL: "redis://" + unusedRedisAddr + "/0"}, discardLogger())

	assert.Nil(t, client)
	require.ErrorIs(t, err, context.Canceled)
}

func TestInitRevocationRedis_EveryFailureIsLoggedOnce(t *testing.T) {
	cancelled, cancel := context.WithCancel(context.Background())
	cancel()
	for _, testCase := range []struct {
		name string
		ctx  context.Context
		url  string
	}{
		{name: "not configured", ctx: context.Background(), url: ""},
		{name: "invalid URL", ctx: context.Background(), url: "redis://%zz"},
		{name: "certificate verification disabled", ctx: context.Background(), url: "rediss://" + unusedRedisAddr + "/0?skip_verify=true"},
		{name: "retry budget spent", ctx: context.Background(), url: "redis://" + unusedRedisAddr + "/0"},
		{name: "shutdown during the start", ctx: cancelled, url: "redis://" + unusedRedisAddr + "/0"},
	} {
		t.Run(testCase.name, func(t *testing.T) {
			gatedBootstrap(t)
			logger, logs := recordingLogger()

			client, err := initRevocationRedis(testCase.ctx, &config.Config{RevocationRedisURL: testCase.url}, logger)

			assert.Nil(t, client)
			require.Error(t, err)
			assert.Equal(t, 1, strings.Count(logs.String(), "Revocation Redis initialization failed"))
		})
	}
}
