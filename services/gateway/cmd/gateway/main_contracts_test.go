package main

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/alicebob/miniredis/v2"
	"github.com/gin-gonic/gin"
	"github.com/prometheus/client_golang/prometheus"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
	"google.golang.org/grpc"

	pb "github.com/university-ecosystem/core/gen/go/file_processor/v1"
	"github.com/university-ecosystem/gateway/internal/config"
	"github.com/university-ecosystem/services/pkg/spiffe"
)

type contractFileClient struct {
	pb.FileProcessingServiceClient
}

func ginRequestsMatching(t *testing.T, want map[string]string) float64 {
	t.Helper()
	families, err := prometheus.DefaultGatherer.Gather()
	require.NoError(t, err)
	var total float64
	for _, family := range families {
		if family.GetName() != "gin_requests_total" {
			continue
		}
		for _, metric := range family.GetMetric() {
			labels := make(map[string]string, len(metric.GetLabel()))
			for _, label := range metric.GetLabel() {
				labels[label.GetName()] = label.GetValue()
			}
			matched := true
			for key, value := range want {
				if labels[key] != value {
					matched = false
					break
				}
			}
			if matched {
				total += metric.GetCounter().GetValue()
			}
		}
	}
	return total
}

func TestRun_WithFileProcessingEnabledPassesConnectionAndClientToRouterAndClosesIt(t *testing.T) {
	setValidRunEnvironment(t)
	t.Setenv("FILE_PROCESSING_ENABLED", "true")

	wantConn := &grpc.ClientConn{}
	wantClient := &contractFileClient{}
	wantErr := errors.New("synthetic router setup failure")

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
	initGRPCFunc = func(*config.Config, *slog.Logger, ...*spiffe.Client) (*grpc.ClientConn, pb.FileProcessingServiceClient, error) {
		return wantConn, wantClient, nil
	}
	var gotConn *grpc.ClientConn
	var gotClient pb.FileProcessingServiceClient
	var gotDisabled bool
	setupRouterFunc = func(cfg *config.Config, _ *slog.Logger, conn *grpc.ClientConn, client pb.FileProcessingServiceClient, _ ...any) (*gin.Engine, error) {
		gotConn = conn
		gotClient = client
		gotDisabled = cfg.FileProcessingDisabled
		return nil, wantErr
	}
	var closedConn *grpc.ClientConn
	closeGRPCConnFunc = func(conn *grpc.ClientConn) error {
		closedConn = conn
		return nil
	}
	hooksMu.Unlock()

	assert.ErrorIs(t, run(), wantErr)
	assert.False(t, gotDisabled)
	assert.Same(t, wantConn, gotConn)
	assert.Same(t, wantClient, gotClient)
	assert.Same(t, wantConn, closedConn)
}

func TestSetupRouter_WiresRequestMetricsBehindLimiterAndBeforeAuth(t *testing.T) {
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	t.Cleanup(backend.Close)

	mr := miniredis.RunT(t)
	ctx, cancel := context.WithCancel(context.Background())
	lifecycle := &routerLifecycle{}
	t.Cleanup(func() {
		cancel()
		assert.NoError(t, lifecycle.Close())
	})
	cfg := &config.Config{
		BackendURL:         backend.URL,
		WsHubURL:           "http://127.0.0.1:1",
		JWTSecret:          routeBranchJWTSecret,
		AllowedOrigins:     []string{"https://Uni.Example:8443"},
		InternalHMACSecret: "contracts-internal-secret",
		RedisURL:           "redis://" + mr.Addr(),
		RevocationRedisURL: "redis://" + mr.Addr(),
		RateLimitRPS:       100,
		RateLimitBurst:     200,
	}
	router, err := setupRouter(cfg, slog.New(slog.NewTextHandler(io.Discard, nil)), nil, nil, ctx, lifecycle)
	require.NoError(t, err)

	allowedLabels := map[string]string{
		"code":   "200",
		"method": http.MethodGet,
		"host":   "uni.example:8443",
		"url":    "/api/v1/*path",
	}
	beforeAllowed := ginRequestsMatching(t, allowedLabels)
	allowedReq := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/api/v1/campus/config", nil)
	allowedReq.Host = "uni.example:8443"
	allowedRec := httptest.NewRecorder()
	router.ServeHTTP(allowedRec, allowedReq)
	assert.Equal(t, http.StatusOK, allowedRec.Code)
	assert.InDelta(t, 1, ginRequestsMatching(t, allowedLabels)-beforeAllowed, 0)

	otherLabels := map[string]string{
		"code":   "200",
		"method": http.MethodGet,
		"host":   "other",
		"url":    "/api/v1/*path",
	}
	beforeOther := ginRequestsMatching(t, otherLabels)
	otherReq := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/api/v1/campus/config", nil)
	otherReq.Host = "evil.example"
	otherRec := httptest.NewRecorder()
	router.ServeHTTP(otherRec, otherReq)
	assert.Equal(t, http.StatusOK, otherRec.Code)
	assert.InDelta(t, 1, ginRequestsMatching(t, otherLabels)-beforeOther, 0)

	unauthLabels := map[string]string{
		"code":   "401",
		"method": http.MethodGet,
		"host":   "other",
		"url":    "/api/v1/*path",
	}
	beforeUnauth := ginRequestsMatching(t, unauthLabels)
	unauthReq := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/api/v1/admin/users", nil)
	unauthRec := httptest.NewRecorder()
	router.ServeHTTP(unauthRec, unauthReq)
	assert.Equal(t, http.StatusUnauthorized, unauthRec.Code)
	assert.InDelta(t, 1, ginRequestsMatching(t, unauthLabels)-beforeUnauth, 0)

	beforeUnsafe := ginRequestsMatching(t, nil)
	unsafeReq := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/placeholder", nil)
	unsafeReq.URL.Path = "/api/v1/auth/../users/me"
	unsafeRec := httptest.NewRecorder()
	router.ServeHTTP(unsafeRec, unsafeReq)
	assert.Equal(t, http.StatusNotFound, unsafeRec.Code)
	assert.Zero(t, ginRequestsMatching(t, nil)-beforeUnsafe)

	limitedCtx, limitedCancel := context.WithCancel(context.Background())
	limitedLifecycle := &routerLifecycle{}
	t.Cleanup(func() {
		limitedCancel()
		assert.NoError(t, limitedLifecycle.Close())
	})
	limitedCfg := *cfg
	limitedCfg.RedisURL = "not-a-redis-url"
	limitedRouter, err := setupRouter(&limitedCfg, slog.New(slog.NewTextHandler(io.Discard, nil)), nil, nil, limitedCtx, limitedLifecycle)
	require.NoError(t, err)

	for range 3 {
		rec := httptest.NewRecorder()
		limitedRouter.ServeHTTP(rec, httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/api/v1/campus/config", nil))
		assert.Equal(t, http.StatusOK, rec.Code)
	}
	beforeLimited := ginRequestsMatching(t, nil)
	limitedRec := httptest.NewRecorder()
	limitedRouter.ServeHTTP(limitedRec, httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/api/v1/campus/config", nil))
	assert.Equal(t, http.StatusTooManyRequests, limitedRec.Code)
	assert.Zero(t, ginRequestsMatching(t, nil)-beforeLimited)
}

func TestSetupRouter_ReadinessWithFileProcessingEnabledAndNilConnReturnsNotReady(t *testing.T) {
	mr := miniredis.RunT(t)
	ctx, cancel := context.WithCancel(context.Background())
	lifecycle := &routerLifecycle{}
	t.Cleanup(func() {
		cancel()
		assert.NoError(t, lifecycle.Close())
	})
	cfg := &config.Config{
		BackendURL:             "http://127.0.0.1:1",
		WsHubURL:               "http://127.0.0.1:1",
		JWTSecret:              routeBranchJWTSecret,
		AllowedOrigins:         []string{"http://localhost"},
		RedisURL:               "redis://" + mr.Addr(),
		RevocationRedisURL:     "redis://" + mr.Addr(),
		RateLimitRPS:           100,
		RateLimitBurst:         200,
		FileProcessingDisabled: false,
	}
	router, err := setupRouter(cfg, slog.New(slog.NewTextHandler(io.Discard, nil)), nil, nil, ctx, lifecycle)
	require.NoError(t, err)

	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/health/ready", nil))
	assert.Equal(t, http.StatusServiceUnavailable, rec.Code)
	assert.JSONEq(t, `{"status":"not_ready","service":"gateway"}`, rec.Body.String())
}

func TestSetupRouter_WithoutFileProcessorStillAppliesReadinessGate(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	lifecycle := &routerLifecycle{}
	t.Cleanup(func() {
		cancel()
		assert.NoError(t, lifecycle.Close())
	})
	cfg := &config.Config{
		BackendURL:             "http://127.0.0.1:1",
		WsHubURL:               "http://127.0.0.1:1",
		JWTSecret:              routeBranchJWTSecret,
		AllowedOrigins:         []string{"http://localhost"},
		RedisURL:               "not-a-redis-url",
		RevocationRedisURL:     "not-a-redis-url",
		FileProcessingDisabled: true,
	}
	router, err := setupRouter(cfg, slog.New(slog.NewTextHandler(io.Discard, nil)), nil, nil, ctx, lifecycle)
	require.NoError(t, err)

	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/health/ready", nil))
	assert.Equal(t, http.StatusServiceUnavailable, rec.Code)
	assert.JSONEq(t, `{"status":"not_ready","service":"gateway","degraded":["rate_limit_redis","revocation_redis"]}`, rec.Body.String())
}

func TestSetupRouter_WithFileProcessingEnabledRoutesSyncToFileHandler(t *testing.T) {
	mr := miniredis.RunT(t)
	ctx, cancel := context.WithCancel(context.Background())
	lifecycle := &routerLifecycle{}
	t.Cleanup(func() {
		cancel()
		assert.NoError(t, lifecycle.Close())
	})
	cfg := &config.Config{
		BackendURL:             "http://127.0.0.1:1",
		WsHubURL:               "http://127.0.0.1:1",
		JWTSecret:              routeBranchJWTSecret,
		AllowedOrigins:         []string{"http://localhost"},
		RedisURL:               "redis://" + mr.Addr(),
		RevocationRedisURL:     "redis://" + mr.Addr(),
		RateLimitRPS:           100,
		RateLimitBurst:         200,
		FileProcessingDisabled: false,
	}
	router, err := setupRouter(cfg, slog.New(slog.NewTextHandler(io.Discard, nil)), nil, nil, ctx, lifecycle)
	require.NoError(t, err)

	req := httptest.NewRequestWithContext(t.Context(), http.MethodPost, "/api/v1/files/process/sync", nil)
	req.Header.Set("Authorization", "Bearer "+signRouteBranchToken(t, "user-sync", "jti-sync", true))
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	assert.Equal(t, http.StatusServiceUnavailable, rec.Code)
	assert.JSONEq(t, `{"error":"File processor unavailable"}`, rec.Body.String())
}

func TestSetupRouter_WithoutFileProcessorSignsProxiedIdentity(t *testing.T) {
	const (
		userID = "7c6e7d35-d8f8-4d89-bc93-41195151ab9f"
		jti    = "14e7c925-3b78-4f60-8f43-350c3a07f710"
	)
	signingValue := strings.Repeat("h", 32)
	var captured http.Header
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		captured = r.Header.Clone()
		w.WriteHeader(http.StatusNoContent)
	}))
	t.Cleanup(backend.Close)

	mr := miniredis.RunT(t)
	ctx, cancel := context.WithCancel(context.Background())
	lifecycle := &routerLifecycle{}
	t.Cleanup(func() {
		cancel()
		assert.NoError(t, lifecycle.Close())
	})
	cfg := &config.Config{
		BackendURL:             backend.URL,
		WsHubURL:               "http://127.0.0.1:1",
		JWTSecret:              routeBranchJWTSecret,
		AllowedOrigins:         []string{"http://localhost"},
		InternalHMACSecret:     signingValue,
		RedisURL:               "redis://" + mr.Addr(),
		RevocationRedisURL:     "redis://" + mr.Addr(),
		RateLimitRPS:           100,
		RateLimitBurst:         200,
		FileProcessingDisabled: true,
	}
	router, err := setupRouter(cfg, slog.New(slog.NewTextHandler(io.Discard, nil)), nil, nil, ctx, lifecycle)
	require.NoError(t, err)

	req := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/api/v1/users/me", nil)
	req.Header.Set("Authorization", "Bearer "+signRouteBranchToken(t, userID, jti, true))
	req.Header.Set("X-User-ID", "forged-user")
	req.Header.Set("X-Internal-Signature", "forged-signature")
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, req)

	assert.Equal(t, http.StatusNoContent, rec.Code)
	assert.Equal(t, userID, captured.Get("X-User-ID"))
	assert.Equal(t, jti, captured.Get("X-Session-ID"))
	mac := hmac.New(sha256.New, []byte(signingValue))
	_, err = mac.Write([]byte(userID + ":" + jti))
	require.NoError(t, err)
	assert.Equal(t, hex.EncodeToString(mac.Sum(nil)), captured.Get("X-Internal-Signature"))
}

func TestSetupRouter_TrimsFileProcessingCapabilitySecretForSyncRoute(t *testing.T) {
	const validPayload = `{"id":"550e8400-e29b-41d4-a716-446655440000","type":"image_resize","source_key":"in.png","dest_key":"out.png"}`

	cases := []struct {
		name       string
		secret     string
		wantStatus int
		wantBody   string
	}{
		{
			name:       "padded secret enforces capability header",
			secret:     "  synthetic-cap-secret  ",
			wantStatus: http.StatusForbidden,
			wantBody:   `{"error":"forbidden"}`,
		},
		{
			name:       "whitespace-only secret disables capability header requirement",
			secret:     "   ",
			wantStatus: http.StatusServiceUnavailable,
			wantBody:   `{"error":"File processor unavailable"}`,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			mr := miniredis.RunT(t)
			ctx, cancel := context.WithCancel(context.Background())
			lifecycle := &routerLifecycle{}
			t.Cleanup(func() {
				cancel()
				assert.NoError(t, lifecycle.Close())
			})
			cfg := &config.Config{
				BackendURL:                     "http://127.0.0.1:1",
				WsHubURL:                       "http://127.0.0.1:1",
				JWTSecret:                      routeBranchJWTSecret,
				AllowedOrigins:                 []string{"http://localhost"},
				RedisURL:                       "redis://" + mr.Addr(),
				RevocationRedisURL:             "redis://" + mr.Addr(),
				RateLimitRPS:                   100,
				RateLimitBurst:                 200,
				FileProcessingDisabled:         false,
				FileProcessingCapabilitySecret: tc.secret,
			}
			router, err := setupRouter(cfg, slog.New(slog.NewTextHandler(io.Discard, nil)), &grpc.ClientConn{}, nil, ctx, lifecycle)
			require.NoError(t, err)

			req := httptest.NewRequestWithContext(t.Context(), http.MethodPost, "/api/v1/files/process/sync", strings.NewReader(validPayload))
			req.Header.Set("Content-Type", "application/json")
			req.Header.Set("Authorization", "Bearer "+signRouteBranchToken(t, "user-cap", "jti-cap", true))
			rec := httptest.NewRecorder()
			router.ServeHTTP(rec, req)

			assert.Equal(t, tc.wantStatus, rec.Code)
			assert.JSONEq(t, tc.wantBody, rec.Body.String())
		})
	}
}
