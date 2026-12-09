package main

import (
	"bytes"
	"context"
	"errors"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"
	goredis "github.com/redis/go-redis/v9"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"github.com/university-ecosystem/ws-hub/pkg/config"
)

func TestWave2_GO019_ReadinessRedactsRedisErrorAndDoesNotHoldMutexAcrossPing(t *testing.T) {
	mr := miniredis.RunT(t)
	rdb := goredis.NewClient(&goredis.Options{Addr: mr.Addr()})
	t.Cleanup(func() { require.NoError(t, rdb.Close()) })

	oldPing := healthRedisPingFunc
	t.Cleanup(func() { healthRedisPingFunc = oldPing })

	started := make(chan struct{})
	release := make(chan struct{})
	var sawDeadline bool
	healthRedisPingFunc = func(ctx context.Context, _ *goredis.Client) error {
		_, sawDeadline = ctx.Deadline()
		select {
		case <-started:
		default:
			close(started)
		}
		<-release
		return errors.New("dial tcp 10.96.0.10:6379: i/o timeout: secret-internal-host")
	}

	var logBuf bytes.Buffer
	logger := slog.New(slog.NewTextHandler(&logBuf, nil))
	cfg := &config.Config{Port: "8081", BackendURL: "http://localhost:1"}
	h, err := setupHubWithRevocation(context.Background(), cfg, logger, nil, rdb, nil)
	require.NoError(t, err)
	t.Cleanup(h.Stop)
	mux := http.NewServeMux()
	setupHandlers(mux, h, cfg, logger, nil, rdb)

	var cache redisPingCache
	pingDone := make(chan string, 1)
	go func() {
		pingDone <- cache.ping(context.Background(), rdb, 5*time.Second)
	}()

	select {
	case <-started:
	case <-time.After(2 * time.Second):
		t.Fatal("healthRedisPingFunc was not invoked")
	}

	locked := make(chan bool, 1)
	go func() {
		cache.mu.Lock()
		isZero := cache.updated.IsZero()
		cache.mu.Unlock()
		locked <- isZero
	}()
	select {
	case isZero := <-locked:
		assert.True(t, isZero)
	case <-time.After(300 * time.Millisecond):
		close(release)
		t.Fatal("redisPingCache.ping must not hold c.mu while awaiting Redis network I/O")
	}

	close(release)
	status := <-pingDone
	assert.True(t, sawDeadline, "healthRedisPingFunc must receive a bounded timeout context")
	assert.Equal(t, "unhealthy", status)

	// Cached unhealthy status must also return static "unhealthy".
	assert.Equal(t, "unhealthy", cache.ping(context.Background(), rdb, 5*time.Second))

	// HTTP readiness endpoint must set Content-Type: application/json and not leak raw error.
	healthRedisPingFunc = func(context.Context, *goredis.Client) error {
		return errors.New("dial tcp 10.96.0.10:6379: raw-leak-token")
	}
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/health/ready", nil)
	mux.ServeHTTP(rec, req)
	assert.Equal(t, http.StatusServiceUnavailable, rec.Code)
	assert.Equal(t, "application/json", rec.Header().Get("Content-Type"))
	assert.NotContains(t, rec.Body.String(), "raw-leak-token")
	assert.Contains(t, rec.Body.String(), `"redis":"unhealthy"`)
	assert.Contains(t, logBuf.String(), "raw-leak-token")
}
