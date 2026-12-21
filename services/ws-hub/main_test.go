package main

import (
	"bufio"
	"context"
	"errors"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"
	"github.com/nats-io/nats.go"
	"github.com/quic-go/webtransport-go"
	"github.com/redis/go-redis/v9"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"github.com/university-ecosystem/ws-hub/pkg/config"
	"github.com/university-ecosystem/ws-hub/pkg/hub"
)

func TestLoadConfig_ReturnsDefaultValues(t *testing.T) {
	t.Setenv("WS_HUB_PORT", "")
	t.Setenv("NATS_URL", "")
	t.Setenv("JWT_SECRET", "")
	t.Setenv("JWT_SECRETS", "")

	cfg, err := config.LoadConfig()
	require.NoError(t, err)

	assert.Equal(t, "8081", cfg.Port)
	assert.Equal(t, "nats://nats:4222", cfg.NatsURL)
	assert.Empty(t, cfg.JWTSecrets)
}

func TestLoadConfig_ReadsLegacyJWTSecret(t *testing.T) {
	t.Setenv("WS_HUB_PORT", "9999")
	t.Setenv("NATS_URL", "nats://custom:4222")
	t.Setenv("JWT_SECRETS", "")
	t.Setenv("JWT_SECRET", "super-secret")

	cfg, err := config.LoadConfig()
	require.NoError(t, err)

	assert.Equal(t, "9999", cfg.Port)
	assert.Equal(t, "nats://custom:4222", cfg.NatsURL)
	assert.Equal(t, []string{"super-secret"}, cfg.JWTSecrets)
}

func TestLoadConfig_ReadsMultipleJWTSecrets(t *testing.T) {
	t.Setenv("JWT_SECRETS", "new-key, old-key")
	t.Setenv("JWT_SECRET", "")

	cfg, err := config.LoadConfig()
	require.NoError(t, err)

	// JWT_SECRETS takes precedence; both secrets loaded for rotation support.
	assert.Equal(t, []string{"new-key", "old-key"}, cfg.JWTSecrets)
}

func TestConfig_StructFields(t *testing.T) {
	cfg := config.Config{
		Port:       "8080",
		NatsURL:    "nats://localhost:4222",
		JWTSecrets: []string{"secret"},
	}

	assert.Equal(t, "8080", cfg.Port)
	assert.Equal(t, "nats://localhost:4222", cfg.NatsURL)
	assert.Equal(t, []string{"secret"}, cfg.JWTSecrets)
}

func TestMessage_JSONTags(t *testing.T) {
	msg := hub.Message{
		Type:    "chat",
		Room:    "room-1",
		Payload: []byte(`{"text":"hello"}`),
		From:    "user-1",
		To:      "user-2",
	}

	assert.Equal(t, "chat", msg.Type)
	assert.Equal(t, "room-1", msg.Room)
	assert.Equal(t, "user-1", msg.From)
	assert.Equal(t, "user-2", msg.To)
}

func TestClient_InitialState(t *testing.T) {
	client := &hub.Client{
		ID:     "client-123",
		UserID: "user-456",
		Rooms:  make(map[string]bool),
		Send:   make(chan []byte, 256),
	}

	assert.Equal(t, "client-123", client.ID)
	assert.Equal(t, "user-456", client.UserID)
	assert.Empty(t, client.Rooms)
	assert.NotNil(t, client.Send)
}

func TestHub_InitialState(t *testing.T) {
	h := &hub.Hub{
		Clients:    make(map[string]*hub.Client),
		Rooms:      make(map[string]map[*hub.Client]bool),
		Register:   make(chan *hub.Client),
		Unregister: make(chan *hub.Client),
		Broadcast:  make(chan *hub.Message, 256),
	}

	assert.Empty(t, h.Clients)
	assert.Empty(t, h.Rooms)
	assert.NotNil(t, h.Register)
	assert.NotNil(t, h.Unregister)
	assert.NotNil(t, h.Broadcast)
}

func TestInitLogger(t *testing.T) {
	logger := initLogger()
	assert.NotNil(t, logger)
}

func TestInitRedis_FailsGracefully(t *testing.T) {
	gatedBootstrap(t) // the gate refuses every dial: Redis is unreachable
	cfg := &config.Config{
		RedisURL: unusedRedisAddr,
	}
	logger := initLogger()
	rdb := initRedis(context.Background(), cfg, logger)
	// An unreachable Redis keeps its client so that it can connect later.
	require.NotNil(t, rdb)
	require.NoError(t, rdb.Close())
}

func TestSetupHubAndHandlers_ProbesHealth(t *testing.T) {
	http.DefaultServeMux = http.NewServeMux()

	cfg := &config.Config{
		Port:           "8081",
		BackendURL:     "http://localhost:1",
		AllowedOrigins: []string{"http://localhost:3000"},
	}
	logger := initLogger()

	h, err := setupHubWithRevocation(context.Background(), cfg, logger, nil, nil, nil)
	require.NoError(t, err)
	assert.NotNil(t, h)

	mux := http.NewServeMux()
	setupHandlers(mux, h, cfg, logger, nil, nil)

	t.Run("liveness endpoint", func(t *testing.T) {
		rec := httptest.NewRecorder()
		req, err := http.NewRequestWithContext(t.Context(), http.MethodGet, "/health/live", nil)
		require.NoError(t, err)
		mux.ServeHTTP(rec, req)
		assert.Equal(t, http.StatusOK, rec.Code)
		assert.Contains(t, rec.Body.String(), "alive")
	})

	t.Run("readiness endpoint degraded", func(t *testing.T) {
		rec := httptest.NewRecorder()
		req, err := http.NewRequestWithContext(t.Context(), http.MethodGet, "/health/ready", nil)
		require.NoError(t, err)
		mux.ServeHTTP(rec, req)
		// Expecting 502/503 because NATS/Redis/JWKS are not initialized/configured
		assert.Equal(t, http.StatusServiceUnavailable, rec.Code)
		assert.Contains(t, rec.Body.String(), "degraded")
	})

	t.Run("legacy health endpoint", func(t *testing.T) {
		rec := httptest.NewRecorder()
		req, err := http.NewRequestWithContext(t.Context(), http.MethodGet, "/health", nil)
		require.NoError(t, err)
		mux.ServeHTTP(rec, req)
		assert.Equal(t, http.StatusOK, rec.Code)
		assert.Contains(t, rec.Body.String(), "healthy")
	})

	for _, path := range []string{"/ws", "/ws/chat"} {
		t.Run("websocket endpoint rejects non-upgrade at "+path, func(t *testing.T) {
			rec := httptest.NewRecorder()
			req, err := http.NewRequestWithContext(t.Context(), http.MethodGet, path, nil)
			require.NoError(t, err)
			mux.ServeHTTP(rec, req)
			// websocket upgrade should fail with unauthorized due to missing ticket
			assert.Equal(t, http.StatusUnauthorized, rec.Code)
		})
	}

	// /metrics is unauthenticated, so it must not share the public
	// WebSocket listener. It is served only by the separate metrics listener.
	t.Run("metrics are not served on the public listener", func(t *testing.T) {
		rec := httptest.NewRecorder()
		req, err := http.NewRequestWithContext(t.Context(), http.MethodGet, "/metrics", nil)
		require.NoError(t, err)
		mux.ServeHTTP(rec, req)
		assert.Equal(t, http.StatusNotFound, rec.Code)
	})
}

func TestNewMetricsServer_ServesOnlyScrapeEndpoint(t *testing.T) {
	srv := newMetricsServer("127.0.0.1:0")

	rec := httptest.NewRecorder()
	req, err := http.NewRequestWithContext(t.Context(), http.MethodGet, "/metrics", nil)
	require.NoError(t, err)
	srv.Handler.ServeHTTP(rec, req)
	assert.Equal(t, http.StatusOK, rec.Code)

	for _, path := range []string{"/ws", "/ws/chat", "/health/live", "/"} {
		t.Run("not exposed at "+path, func(t *testing.T) {
			rec := httptest.NewRecorder()
			req, err := http.NewRequestWithContext(t.Context(), http.MethodGet, path, nil)
			require.NoError(t, err)
			srv.Handler.ServeHTTP(rec, req)
			assert.Equal(t, http.StatusNotFound, rec.Code)
		})
	}
}

func TestNewMetricsServer_ServesScrapeEndpointOnItsListener(t *testing.T) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	require.NoError(t, err)
	srv := newMetricsServer(listener.Addr().String())
	serveErr := make(chan error, 1)
	go func() { serveErr <- srv.Serve(listener) }()
	t.Cleanup(func() {
		require.NoError(t, srv.Close())
		require.ErrorIs(t, <-serveErr, http.ErrServerClosed)
	})

	req, err := http.NewRequestWithContext(t.Context(), http.MethodGet, "http://"+listener.Addr().String()+"/metrics", nil)
	require.NoError(t, err)
	resp, err := http.DefaultClient.Do(req)
	require.NoError(t, err)
	require.NotNil(t, resp)
	defer resp.Body.Close()
	assert.Equal(t, http.StatusOK, resp.StatusCode)
}

// freeLoopbackAddr returns a loopback address that was free when probed.
func freeLoopbackAddr(t *testing.T) string {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	require.NoError(t, err)
	addr := listener.Addr().String()
	require.NoError(t, listener.Close())
	return addr
}

// metricsScrapeStatus returns the scrape status, or zero while nothing accepts on addr.
func metricsScrapeStatus(ctx context.Context, addr string) int {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://"+addr+"/metrics", nil)
	if err != nil {
		return 0
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil || resp == nil {
		return 0
	}
	defer resp.Body.Close()
	return resp.StatusCode
}

// the scrape-only listener is part of the hub lifecycle. It must serve
// while the hub runs and stop with it.
func TestRunServer_MetricsListenerServesScrapeUntilShutdown(t *testing.T) {
	resetBootstrapSeams(t)
	webTransportServeFunc = func(*webtransport.Server, net.PacketConn) error { return nil }
	metricsAddr := freeLoopbackAddr(t)
	cfg := &config.Config{Port: "0", WebTransportPort: "0", MetricsAddr: metricsAddr}
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	h := mustNewTestHub(t, nil, logger, nil, cfg, nil)
	quit := make(chan os.Signal, 1)
	done := make(chan error, 1)
	go func() { done <- runServer(cfg, logger, h, http.NewServeMux(), quit) }()

	require.Eventually(t, func() bool {
		return metricsScrapeStatus(t.Context(), metricsAddr) == http.StatusOK
	}, 2*time.Second, 10*time.Millisecond, "the metrics listener must serve scrapes while the hub runs")
	quit <- os.Interrupt

	select {
	case err := <-done:
		require.NoError(t, err)
	case <-time.After(5 * time.Second):
		t.Fatal("runServer did not shut down after the metrics listener started")
	}
}

// A metrics listener that cannot bind is a startup/runtime error, not a silent
// degradation: the process must not run without its configured scrape boundary.
func TestRunServer_MetricsListenerBindFailureStopsServer(t *testing.T) {
	resetBootstrapSeams(t)
	webTransportServeFunc = func(*webtransport.Server, net.PacketConn) error { return nil }
	cfg := &config.Config{Port: "0", WebTransportPort: "0", MetricsAddr: "-1"}
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	h := mustNewTestHub(t, nil, logger, nil, cfg, nil)
	done := make(chan error, 1)
	go func() { done <- runServer(cfg, logger, h, http.NewServeMux(), make(chan os.Signal, 1)) }()

	select {
	case err := <-done:
		require.Error(t, err)
	case <-time.After(5 * time.Second):
		t.Fatal("runServer must return when the metrics listener cannot bind")
	}
}

// A failed metrics shutdown is logged; it does not replace the hub's own result.
func TestRunServer_MetricsShutdownFailureIsLoggedNotReturned(t *testing.T) {
	resetBootstrapSeams(t)
	webTransportServeFunc = func(*webtransport.Server, net.PacketConn) error { return nil }
	metricsAddr := freeLoopbackAddr(t)
	wantShutdown := errors.New("metrics shutdown failed")
	shutdownHTTPServerFunc = func(srv *http.Server, ctx context.Context) error {
		if err := srv.Shutdown(ctx); err != nil {
			return err
		}
		if srv.Addr == metricsAddr {
			return wantShutdown
		}
		return nil
	}
	cfg := &config.Config{Port: "0", WebTransportPort: "0", MetricsAddr: metricsAddr}
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	h := mustNewTestHub(t, nil, logger, nil, cfg, nil)
	quit := make(chan os.Signal, 1)
	quit <- os.Interrupt
	done := make(chan error, 1)
	go func() { done <- runServer(cfg, logger, h, http.NewServeMux(), quit) }()

	select {
	case err := <-done:
		require.NoError(t, err)
	case <-time.After(5 * time.Second):
		t.Fatal("runServer did not shut down when the metrics shutdown failed")
	}
}

func TestSetupHub_JWKS(t *testing.T) {
	cfg := &config.Config{
		Port:           "8081",
		BackendURL:     "http://localhost:1",
		AllowedOrigins: []string{"http://localhost:3000"},
		JWKSURL:        "http://127.0.0.1:1/jwks",
	}
	logger := initLogger()
	h, err := setupHubWithRevocation(context.Background(), cfg, logger, nil, nil, nil)
	require.NoError(t, err)
	assert.NotNil(t, h)
	assert.True(t, h.HasJWKSCache())
}

func TestRunServer_Error(t *testing.T) {
	cfg := &config.Config{
		Port:             "-1",
		WebTransportPort: "-1",
	}
	logger := initLogger()
	h := mustNewTestHub(t, nil, logger, nil, cfg, nil)
	mux := http.NewServeMux()
	require.Error(t, runServer(cfg, logger, h, mux))
}

func TestSetupHubAndHandlers_ReadinessHealthy(t *testing.T) {
	oldSubscribe := subscribeNATSFunc
	subscribeNATSFunc = func(*hub.Hub, context.Context) error { return nil }
	t.Cleanup(func() { subscribeNATSFunc = oldSubscribe })

	lc := net.ListenConfig{}
	l, err := lc.Listen(t.Context(), "tcp", "127.0.0.1:0")
	require.NoError(t, err)
	defer func() { _ = l.Close() }() //nolint:errcheck // test listener cleanup

	go func() {
		conn, err := l.Accept()
		if err != nil {
			return
		}
		defer func() { _ = conn.Close() }() //nolint:errcheck // test conn cleanup
		if _, writeErr := conn.Write([]byte(`INFO {"server_id":"MOCK","version":"2.0.0","host":"127.0.0.1","port":4222,"auth_required":false}` + "\r\n")); writeErr != nil {
			t.Logf("mock NATS INFO write failed: %v", writeErr)
			return
		}

		reader := bufio.NewReader(conn)
		for {
			line, err := reader.ReadString('\n')
			if err != nil {
				return
			}
			if strings.HasPrefix(line, "PING") {
				if _, writeErr := conn.Write([]byte("PONG\r\n")); writeErr != nil {
					t.Logf("mock NATS PONG write failed: %v", writeErr)
					return
				}
			}
		}
	}()

	nc, err := nats.Connect("nats://" + l.Addr().String())
	require.NoError(t, err)
	t.Cleanup(func() {
		closeNATSConnection(nc)
		assert.False(t, nc.IsConnected())
	})

	mr := miniredis.RunT(t)
	rdb := redis.NewClient(&redis.Options{Addr: mr.Addr()})
	defer func() { _ = rdb.Close() }() //nolint:errcheck // test cleanup

	cfg := &config.Config{
		Port:           "8081",
		BackendURL:     "http://localhost:1",
		AllowedOrigins: []string{"http://localhost:3000"},
		JWKSURL:        "http://127.0.0.1:1/jwks",
	}
	logger := initLogger()

	h, err := setupHubWithRevocation(context.Background(), cfg, logger, nc, rdb, nil)
	require.NoError(t, err)
	mux := http.NewServeMux()
	setupHandlers(mux, h, cfg, logger, nc, rdb)

	rec := httptest.NewRecorder()
	req, err := http.NewRequestWithContext(context.Background(), http.MethodGet, "/health/ready", nil)
	require.NoError(t, err)
	mux.ServeHTTP(rec, req)
	assert.Equal(t, http.StatusOK, rec.Code)
	assert.Contains(t, rec.Body.String(), "ready")
}

func TestSetupHubAndHandlers_ReadinessRedisPingError(t *testing.T) {
	rdb := redis.NewClient(&redis.Options{Addr: "127.0.0.1:1"})
	defer func() { _ = rdb.Close() }() //nolint:errcheck // test cleanup

	cfg := &config.Config{
		Port:           "8081",
		BackendURL:     "http://localhost:1",
		AllowedOrigins: []string{"http://localhost:3000"},
	}
	logger := initLogger()

	h, err := setupHubWithRevocation(context.Background(), cfg, logger, nil, rdb, nil)
	require.NoError(t, err)
	mux := http.NewServeMux()
	setupHandlers(mux, h, cfg, logger, nil, rdb)

	rec := httptest.NewRecorder()
	req, err := http.NewRequestWithContext(context.Background(), http.MethodGet, "/health/ready", nil)
	require.NoError(t, err)
	mux.ServeHTTP(rec, req)
	assert.Equal(t, http.StatusServiceUnavailable, rec.Code)
	assert.Contains(t, rec.Body.String(), "degraded")
}
