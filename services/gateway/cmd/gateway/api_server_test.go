package main

import (
	"reflect"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"github.com/university-ecosystem/gateway/internal/config"
)

// A whole-request ReadTimeout would cut off slow chat-attachment uploads, so the
// public listener keeps it at zero and relies on the per-request body deadline.
func TestNewAPIServerBoundsHeadersButNotTheWholeRequest(t *testing.T) {
	srv := newAPIServer(":8080", nil)

	assert.Equal(t, ":8080", srv.Addr)
	assert.Equal(t, 5*time.Second, srv.ReadHeaderTimeout)
	assert.Zero(t, srv.ReadTimeout)
	assert.Zero(t, srv.WriteTimeout, "WebSocket upgrades need an unbounded write side")
	assert.Equal(t, 120*time.Second, srv.IdleTimeout)
	assert.Equal(t, 1<<13, srv.MaxHeaderBytes)
}

func TestSetupRouterInstallsTheBodyReadDeadline(t *testing.T) {
	mr := miniredis.RunT(t)
	cfg := &config.Config{
		Port:               "8080",
		BackendURL:         "http://127.0.0.1:1",
		WsHubURL:           "http://127.0.0.1:1",
		RedisURL:           "redis://" + mr.Addr() + "/3",
		RevocationRedisURL: "redis://" + mr.Addr() + "/0",
		JWTSecret:          "body-deadline-router-test-secret-at-least-32-bytes",
		AllowedOrigins:     []string{"*"},
		Environment:        "testing",
	}
	router, err := setupRouter(cfg, initLogger(), nil, nil, t.Context())
	require.NoError(t, err)

	var names []string
	for _, handler := range router.Handlers {
		names = append(names, runtime.FuncForPC(reflect.ValueOf(handler).Pointer()).Name())
	}
	installed := false
	for _, name := range names {
		installed = installed || strings.Contains(name, "middleware.BodyReadDeadline")
	}
	assert.True(t, installed, "global handlers: %v", names)
}
