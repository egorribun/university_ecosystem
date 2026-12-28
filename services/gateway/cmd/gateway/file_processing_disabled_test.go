package main

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/alicebob/miniredis/v2"
	"github.com/gin-gonic/gin"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
	"google.golang.org/grpc"

	pb "github.com/university-ecosystem/core/gen/go/file_processor/v1"
	"github.com/university-ecosystem/gateway/internal/config"
	"github.com/university-ecosystem/services/pkg/spiffe"
)

func TestRun_WithoutFileProcessorDialsNothing(t *testing.T) {
	setValidRunEnvironment(t)
	t.Setenv("FILE_PROCESSING_ENABLED", "false")
	hooksMu.Lock()
	oldTracer := initTracerFunc
	oldGRPC := initGRPCFunc
	oldSetup := setupRouterFunc
	oldClose := closeGRPCConnFunc
	t.Cleanup(func() {
		hooksMu.Lock()
		initTracerFunc = oldTracer
		initGRPCFunc = oldGRPC
		setupRouterFunc = oldSetup
		closeGRPCConnFunc = oldClose
		hooksMu.Unlock()
	})
	initTracerFunc = func(context.Context, *config.Config) (*sdktrace.TracerProvider, error) {
		return nil, errors.New("tracing disabled in test")
	}
	dialled, closed := false, false
	initGRPCFunc = func(*config.Config, *slog.Logger, ...*spiffe.Client) (*grpc.ClientConn, pb.FileProcessingServiceClient, error) {
		dialled = true
		return &grpc.ClientConn{}, nil, nil
	}
	closeGRPCConnFunc = func(*grpc.ClientConn) error {
		closed = true
		return nil
	}
	wantErr := errors.New("synthetic router setup failure")
	var gotConn *grpc.ClientConn
	var gotDisabled bool
	setupRouterFunc = func(cfg *config.Config, _ *slog.Logger, conn *grpc.ClientConn, _ pb.FileProcessingServiceClient, _ ...any) (*gin.Engine, error) {
		gotConn, gotDisabled = conn, cfg.FileProcessingDisabled
		return nil, wantErr
	}
	hooksMu.Unlock()

	assert.ErrorIs(t, run(), wantErr)
	assert.False(t, dialled)
	assert.False(t, closed)
	assert.Nil(t, gotConn)
	assert.True(t, gotDisabled)
}

func TestSetupRouter_WithoutFileProcessorIsReadyAndRefusesTheSyncRoute(t *testing.T) {
	mr := miniredis.RunT(t)
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	cfg := &config.Config{
		BackendURL:             "http://127.0.0.1:1",
		WsHubURL:               "http://127.0.0.1:1",
		JWTSecret:              routeBranchJWTSecret,
		AllowedOrigins:         []string{"http://localhost"},
		InternalHMACSecret:     "route-branch-internal-secret",
		RedisURL:               "redis://" + mr.Addr(),
		RevocationRedisURL:     "redis://" + mr.Addr(),
		RateLimitRPS:           100,
		RateLimitBurst:         200,
		FileProcessingDisabled: true,
	}
	router, err := setupRouter(cfg, slog.New(slog.NewTextHandler(io.Discard, nil)), nil, nil, ctx)
	require.NoError(t, err)
	server := httptest.NewServer(router)
	t.Cleanup(server.Close)

	ask := func(method, path, token string) (int, string) {
		req, err := http.NewRequestWithContext(t.Context(), method, server.URL+path, nil)
		require.NoError(t, err)
		if token != "" {
			req.Header.Set("Authorization", "Bearer "+token)
		}
		response, err := server.Client().Do(req)
		require.NoError(t, err)
		if response == nil {
			t.Fatal("expected a response from the test server")
		}
		body, err := io.ReadAll(response.Body)
		require.NoError(t, err)
		require.NoError(t, response.Body.Close())
		return response.StatusCode, string(body)
	}

	status, body := ask(http.MethodGet, "/health/ready", "")
	assert.Equal(t, http.StatusOK, status)
	assert.JSONEq(t, `{"status":"ready","service":"gateway"}`, body)

	status, body = ask(http.MethodPost, "/api/v1/files/process/sync", signRouteBranchToken(t, "user-1", "no-processor", true))
	assert.Equal(t, http.StatusServiceUnavailable, status)
	assert.JSONEq(t, `{"error":"file_processing_disabled"}`, body)

	// The refusal stays behind authentication.
	status, _ = ask(http.MethodPost, "/api/v1/files/process/sync", "")
	assert.Equal(t, http.StatusUnauthorized, status)
}
