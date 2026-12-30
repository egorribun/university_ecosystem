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
	"sync"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"
	"github.com/gin-gonic/gin"
	"github.com/golang-jwt/jwt/v5"
	"github.com/redis/go-redis/v9"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	pb "github.com/university-ecosystem/core/gen/go/file_processor/v1"
	"github.com/university-ecosystem/gateway/internal/config"
	"github.com/university-ecosystem/gateway/middleware"
	"github.com/university-ecosystem/services/pkg/logging"
)

const routeBranchJWTSecret = "route-branch-test-secret-at-least-32-chars-long" // #nosec G101 -- test-only JWT signing secret // pragma: allowlist secret

func TestNewHealthyRedisClient(t *testing.T) {
	t.Run("connected", func(t *testing.T) {
		server := miniredis.RunT(t)
		client, err := newHealthyRedisClient(t.Context(), " redis://"+server.Addr()+" ")
		require.NoError(t, err)
		require.NotNil(t, client)
		require.NoError(t, client.Close())
	})

	t.Run("invalid URL", func(t *testing.T) {
		client, err := newHealthyRedisClient(t.Context(), "not-a-redis-url")
		assert.ErrorContains(t, err, "parse revocation Redis URL")
		assert.Nil(t, client)
	})

	t.Run("unreachable", func(t *testing.T) {
		client, err := newHealthyRedisClient(t.Context(), "redis://127.0.0.1:1")
		assert.ErrorContains(t, err, "connect to revocation Redis")
		assert.Nil(t, client)
	})
}

func TestSetupRouter_RejectsBlankRevocationRedisURL(t *testing.T) {
	redisServer := miniredis.RunT(t)
	cfg := &config.Config{
		BackendURL:         "http://127.0.0.1:1",
		WsHubURL:           "http://127.0.0.1:1",
		RedisURL:           "redis://" + redisServer.Addr() + "/3",
		RevocationRedisURL: "   ",
		JWTSecret:          routeBranchJWTSecret,
		AllowedOrigins:     []string{"http://localhost"},
		RateLimitRPS:       100,
		RateLimitBurst:     200,
	}

	router, err := setupRouter(
		cfg,
		slog.New(slog.NewTextHandler(io.Discard, nil)),
		nil,
		nil,
		t.Context(),
	)

	assert.Nil(t, router)
	assert.ErrorContains(t, err, "REVOCATION_REDIS_URL")
}

func TestSetupRouter_ClosesDedicatedRevocationRedisClientOnContextCancellation(t *testing.T) {
	redisServer := miniredis.RunT(t)
	ctx, cancel := context.WithCancel(context.Background())
	cfg := &config.Config{
		BackendURL:         "http://127.0.0.1:1",
		WsHubURL:           "http://127.0.0.1:1",
		RedisURL:           "redis://" + redisServer.Addr() + "/3",
		RevocationRedisURL: "redis://" + redisServer.Addr() + "/0",
		JWTSecret:          routeBranchJWTSecret,
		AllowedOrigins:     []string{"http://localhost"},
		RateLimitRPS:       100,
		RateLimitBurst:     200,
	}

	var revocationClient *redis.Client
	hooksMu.Lock()
	originalFactory := newRevocationRedisClientFunc
	newRevocationRedisClientFunc = func(ctx context.Context, redisURL string) (*redis.Client, error) {
		client, err := newHealthyRedisClient(ctx, redisURL)
		revocationClient = client
		return client, err
	}
	hooksMu.Unlock()
	t.Cleanup(func() {
		hooksMu.Lock()
		newRevocationRedisClientFunc = originalFactory
		hooksMu.Unlock()
	})

	router, err := setupRouter(
		cfg,
		slog.New(slog.NewTextHandler(io.Discard, nil)),
		nil,
		nil,
		ctx,
	)
	require.NoError(t, err)
	require.NotNil(t, router)
	require.NotNil(t, revocationClient)

	cancel()
	require.Eventually(t, func() bool {
		return revocationClient.Ping(t.Context()).Err() != nil
	}, time.Second, 10*time.Millisecond)
}

func TestRouterLifecycle_CloseIsSynchronousAndIdempotent(t *testing.T) {
	redisServer := miniredis.RunT(t)
	ctx, cancel := context.WithCancel(context.Background())
	lifecycle := &routerLifecycle{}
	cfg := &config.Config{
		BackendURL:         "http://127.0.0.1:1",
		WsHubURL:           "http://127.0.0.1:1",
		RedisURL:           "redis://" + redisServer.Addr() + "/3",
		RevocationRedisURL: "redis://" + redisServer.Addr() + "/0",
		JWTSecret:          routeBranchJWTSecret,
		AllowedOrigins:     []string{"http://localhost"},
		RateLimitRPS:       100,
		RateLimitBurst:     200,
	}

	router, err := setupRouter(
		cfg,
		slog.New(slog.NewTextHandler(io.Discard, nil)),
		nil,
		nil,
		ctx,
		lifecycle,
	)
	require.NoError(t, err)
	require.NotNil(t, router)
	require.NotNil(t, lifecycle.rateLimiter)
	require.NotNil(t, lifecycle.revocationRedisClient)

	cancel()
	require.NoError(t, lifecycle.Close())
	require.Error(t, lifecycle.rateLimiter.GetClient().Ping(t.Context()).Err())
	require.Error(t, lifecycle.revocationRedisClient.Ping(t.Context()).Err())
	require.NoError(t, lifecycle.Close())
}

func TestRouterLifecycle_CloseJoinsResourceErrors(t *testing.T) {
	hooksMu.Lock()
	originalRateLimiterClose := closeRateLimiterFunc
	originalRevocationClose := closeRevocationRedisClientFunc
	t.Cleanup(func() {
		hooksMu.Lock()
		closeRateLimiterFunc = originalRateLimiterClose
		closeRevocationRedisClientFunc = originalRevocationClose
		hooksMu.Unlock()
	})
	closeCalls := 0
	closeRateLimiterFunc = func(*middleware.RateLimiter) error {
		closeCalls++
		return errors.New("rate close failed")
	}
	closeRevocationRedisClientFunc = func(*redis.Client) error {
		closeCalls++
		return errors.New("revocation close failed")
	}
	hooksMu.Unlock()
	lifecycle := &routerLifecycle{
		rateLimiter:           &middleware.RateLimiter{},
		revocationRedisClient: redis.NewClient(&redis.Options{Addr: "127.0.0.1:1"}),
	}

	err := lifecycle.Close()
	require.ErrorContains(t, err, "rate close failed")
	require.ErrorContains(t, err, "revocation close failed")
	require.Equal(t, 2, closeCalls)
	require.EqualError(t, lifecycle.Close(), err.Error())
	require.Equal(t, 2, closeCalls, "idempotent close must not retry resources")
}

func newRouteBranchRouter(t *testing.T, wsHubURL string) (*gin.Engine, context.CancelFunc) {
	t.Helper()
	mr := miniredis.RunT(t)
	ctx, cancel := context.WithCancel(context.Background())
	cfg := &config.Config{
		BackendURL:         "http://127.0.0.1:1",
		WsHubURL:           wsHubURL,
		JWTSecret:          routeBranchJWTSecret,
		AllowedOrigins:     []string{"http://localhost"},
		InternalHMACSecret: "route-branch-internal-secret",
		RedisURL:           "redis://" + mr.Addr(),
		RevocationRedisURL: "redis://" + mr.Addr(),
		RateLimitRPS:       100,
		RateLimitBurst:     200,
	}
	router, err := setupRouter(cfg, slog.New(slog.NewTextHandler(io.Discard, nil)), nil, nil, ctx)
	require.NoError(t, err)
	return router, cancel
}

func newRouteBranchRouterWithUpstreams(t *testing.T, backendURL, wsHubURL string) (*gin.Engine, context.CancelFunc) {
	t.Helper()
	mr := miniredis.RunT(t)
	ctx, cancel := context.WithCancel(context.Background())
	cfg := &config.Config{
		BackendURL:         backendURL,
		WsHubURL:           wsHubURL,
		JWTSecret:          routeBranchJWTSecret,
		AllowedOrigins:     []string{"http://localhost"},
		InternalHMACSecret: "route-branch-internal-secret",
		RedisURL:           "redis://" + mr.Addr(),
		RevocationRedisURL: "redis://" + mr.Addr(),
		RateLimitRPS:       100,
		RateLimitBurst:     200,
	}
	router, err := setupRouter(cfg, slog.New(slog.NewTextHandler(io.Discard, nil)), nil, nil, ctx)
	require.NoError(t, err)
	return router, cancel
}

func signRouteBranchToken(t *testing.T, userID, jti string, isActive bool) string {
	t.Helper()
	now := time.Now()
	token, err := jwt.NewWithClaims(jwt.SigningMethodHS256, jwt.MapClaims{
		"sub":       userID,
		"iss":       middleware.DefaultJWTIssuer,
		"aud":       middleware.DefaultJWTAudience,
		"role":      "student",
		"jti":       jti,
		"is_active": isActive,
		"iat":       now.Unix(),
		"exp":       now.Add(time.Hour).Unix(),
	}).SignedString([]byte(routeBranchJWTSecret))
	require.NoError(t, err)
	return token
}

func TestSetupRouter_AuthenticatedAdminRouteReachesProxy(t *testing.T) {
	router, cancel := newRouteBranchRouter(t, "http://127.0.0.1:1")
	t.Cleanup(cancel)

	server := httptest.NewServer(router)
	t.Cleanup(server.Close)
	req, err := http.NewRequestWithContext(
		context.Background(), http.MethodGet, server.URL+"/api/v1/admin/users", nil,
	)
	require.NoError(t, err)
	token, err := jwt.NewWithClaims(jwt.SigningMethodHS256, jwt.MapClaims{
		"sub":       "user-1",
		"iss":       middleware.DefaultJWTIssuer,
		"aud":       middleware.DefaultJWTAudience,
		"role":      "admin",
		"jti":       "route-jti-1",
		"is_active": true,
		"iat":       time.Now().Unix(),
		"exp":       time.Now().Add(time.Hour).Unix(),
	}).SignedString([]byte(routeBranchJWTSecret))
	require.NoError(t, err)
	req.Header.Set("Authorization", "Bearer "+token)
	response, err := server.Client().Do(req)
	require.NoError(t, err)
	if response == nil {
		t.Fatal("expected a response from the test server")
	}
	t.Cleanup(func() {
		if closeErr := response.Body.Close(); closeErr != nil {
			t.Errorf("close response body: %v", closeErr)
		}
	})

	assert.Equal(t, http.StatusBadGateway, response.StatusCode)
}

func TestSetupRouter_PasswordRecoveryRoutesArePublicOnlyForPOST(t *testing.T) {
	var forwarded []string
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		forwarded = append(forwarded, r.Method+" "+r.URL.Path)
		w.WriteHeader(http.StatusNoContent)
	}))
	t.Cleanup(backend.Close)

	router, cancel := newRouteBranchRouterWithUpstreams(t, backend.URL, "http://127.0.0.1:1")
	t.Cleanup(cancel)

	for _, path := range []string{"/api/v1/password/forgot", "/api/v1/password/reset"} {
		recorder := httptest.NewRecorder()
		request := httptest.NewRequestWithContext(t.Context(), http.MethodPost, path, nil)
		router.ServeHTTP(recorder, request)
		assert.Equal(t, http.StatusNoContent, recorder.Code, path)
	}

	for _, probe := range []struct {
		method string
		path   string
	}{
		{method: http.MethodGet, path: "/api/v1/password/forgot"},
		{method: http.MethodPut, path: "/api/v1/password/reset"},
		{method: http.MethodPost, path: "/api/v1/password/forgot/extra"},
	} {
		recorder := httptest.NewRecorder()
		request := httptest.NewRequestWithContext(t.Context(), probe.method, probe.path, nil)
		router.ServeHTTP(recorder, request)
		assert.Equal(t, http.StatusUnauthorized, recorder.Code, probe.method+" "+probe.path)
	}

	assert.Equal(t, []string{
		"POST /api/v1/password/forgot",
		"POST /api/v1/password/reset",
	}, forwarded)
}

func TestSetupRouter_CSPReportRouteIsPublicOnlyForPOST(t *testing.T) {
	var forwarded []string
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		forwarded = append(forwarded, r.Method+" "+r.URL.Path)
		w.WriteHeader(http.StatusNoContent)
	}))
	t.Cleanup(backend.Close)

	router, cancel := newRouteBranchRouterWithUpstreams(t, backend.URL, "http://127.0.0.1:1")
	t.Cleanup(cancel)

	recorder := httptest.NewRecorder()
	request := httptest.NewRequestWithContext(t.Context(), http.MethodPost, "/api/v1/csp-report", nil)
	router.ServeHTTP(recorder, request)
	assert.Equal(t, http.StatusNoContent, recorder.Code)

	for _, probe := range []struct {
		method string
		path   string
	}{
		{method: http.MethodGet, path: "/api/v1/csp-report"},
		{method: http.MethodPut, path: "/api/v1/csp-report"},
		{method: http.MethodPost, path: "/api/v1/csp-report/extra"},
	} {
		recorder := httptest.NewRecorder()
		request := httptest.NewRequestWithContext(t.Context(), probe.method, probe.path, nil)
		router.ServeHTTP(recorder, request)
		assert.Equal(t, http.StatusUnauthorized, recorder.Code, probe.method+" "+probe.path)
	}

	assert.Equal(t, []string{"POST /api/v1/csp-report"}, forwarded)
}

func TestSetupRouter_WSProxyErrorHandlerReturnsBadGateway(t *testing.T) {
	router, cancel := newRouteBranchRouter(t, "http://127.0.0.1:1")
	t.Cleanup(cancel)

	server := httptest.NewServer(router)
	t.Cleanup(server.Close)
	req, err := http.NewRequestWithContext(context.Background(), http.MethodGet, server.URL+"/ws", nil)
	require.NoError(t, err)
	response, err := server.Client().Do(req)
	require.NoError(t, err)
	if response == nil {
		t.Fatal("expected a response from the test server")
	}
	t.Cleanup(func() {
		if closeErr := response.Body.Close(); closeErr != nil {
			t.Errorf("close response body: %v", closeErr)
		}
	})

	assert.Equal(t, http.StatusBadGateway, response.StatusCode)
}

func TestSetupRouter_ProxyErrorsKeepPathsOutOfLogs(t *testing.T) {
	var logs strings.Builder
	mr := miniredis.RunT(t)
	cfg := &config.Config{
		BackendURL:         "http://127.0.0.1:1",
		WsHubURL:           "http://127.0.0.1:1",
		JWTSecret:          routeBranchJWTSecret,
		AllowedOrigins:     []string{"http://localhost"},
		RedisURL:           "redis://" + mr.Addr(),
		RevocationRedisURL: "redis://" + mr.Addr(),
		RateLimitRPS:       100,
		RateLimitBurst:     200,
	}
	lifecycle := &routerLifecycle{}
	t.Cleanup(func() { assert.NoError(t, lifecycle.Close()) })
	router, err := setupRouter(cfg, logging.NewJSONLogger(&logs, nil), nil, nil, t.Context(), lifecycle)
	require.NoError(t, err)

	for _, tc := range []struct{ name, path, message string }{
		{"backend image", "/api/v1/img/avatars/example-account-avatar.webp", "Proxy error"},
		{"websocket hub", "/ws/example-socket-route", "WS Hub Proxy error"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			logs.Reset()
			rec := httptest.NewRecorder()
			router.ServeHTTP(rec, httptest.NewRequestWithContext(t.Context(), http.MethodGet, tc.path, nil))

			assert.Equal(t, http.StatusBadGateway, rec.Code)
			assert.Contains(t, logs.String(), tc.message)
			assert.Contains(t, logs.String(), `"error_type":"*net.OpError"`)
			assert.NotContains(t, logs.String(), tc.path)
			assert.NotContains(t, logs.String(), `"err":`)
		})
	}
}

func TestSetupRouter_WSTicketUsesAuthenticatedBackendRoute(t *testing.T) {
	const (
		userID = "7c6e7d35-d8f8-4d89-bc93-41195151ab9f"
		jti    = "14e7c925-3b78-4f60-8f43-350c3a07f710"
	)

	type capturedRequest struct {
		authorization string
		cookie        string
		csrf          string
		userID        string
		sessionID     string
		tenantID      string
		signature     string
	}
	var captured capturedRequest
	backendHits := 0
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		backendHits++
		if r.URL.Path != "/ws/ticket" {
			http.NotFound(w, r)
			return
		}
		if r.Method != http.MethodPost {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		captured = capturedRequest{
			authorization: r.Header.Get("Authorization"),
			cookie:        r.Header.Get("Cookie"),
			csrf:          r.Header.Get("X-CSRF-Token"),
			userID:        r.Header.Get("X-User-ID"),
			sessionID:     r.Header.Get("X-Session-ID"),
			tenantID:      r.Header.Get("X-Tenant-ID"),
			signature:     r.Header.Get("X-Internal-Signature"),
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusCreated)
		_, writeErr := w.Write([]byte(`{"ticket":"ticket-value","expires_in":15}`))
		assert.NoError(t, writeErr)
	}))
	t.Cleanup(backend.Close)

	wsHubHits := 0
	wsHub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		wsHubHits++
		w.WriteHeader(http.StatusTeapot)
	}))
	t.Cleanup(wsHub.Close)

	router, cancel := newRouteBranchRouterWithUpstreams(t, backend.URL, wsHub.URL)
	t.Cleanup(cancel)
	server := httptest.NewServer(router)
	t.Cleanup(server.Close)

	token := signRouteBranchToken(t, userID, jti, true)
	req, err := http.NewRequestWithContext(t.Context(), http.MethodPost, server.URL+"/ws/ticket", nil)
	require.NoError(t, err)
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Cookie", "csrf_token=csrf-cookie; preference=dark")
	req.Header.Set("X-CSRF-Token", "csrf-cookie")
	req.Header.Set("X-User-ID", "spoofed-user")
	req.Header.Set("X-Session-ID", "spoofed-session")
	req.Header.Set("X-Tenant-ID", "00000000-0000-0000-0000-000000000999")
	req.Header.Set("X-Internal-Signature", "spoofed-signature")
	response, err := server.Client().Do(req)
	require.NoError(t, err)
	require.NotNil(t, response)
	t.Cleanup(func() { require.NoError(t, response.Body.Close()) })
	assert.Equal(t, http.StatusCreated, response.StatusCode)
	assert.Equal(t, 1, backendHits)
	assert.Zero(t, wsHubHits)
	assert.Equal(t, "Bearer "+token, captured.authorization)
	assert.Equal(t, "csrf_token=csrf-cookie; preference=dark", captured.cookie)
	assert.Equal(t, "csrf-cookie", captured.csrf)
	assert.Equal(t, userID, captured.userID)
	assert.Equal(t, jti, captured.sessionID)
	assert.Empty(t, captured.tenantID)
	mac := hmac.New(sha256.New, []byte("route-branch-internal-secret"))
	_, err = mac.Write([]byte(userID + ":" + jti))
	require.NoError(t, err)
	assert.Equal(t, hex.EncodeToString(mac.Sum(nil)), captured.signature)

	unauthReq, err := http.NewRequestWithContext(t.Context(), http.MethodPost, server.URL+"/ws/ticket", nil)
	require.NoError(t, err)
	unauthReq.Header.Set("Content-Type", "application/json")
	unauthenticated, err := server.Client().Do(unauthReq)
	require.NoError(t, err)
	require.NotNil(t, unauthenticated)
	t.Cleanup(func() { require.NoError(t, unauthenticated.Body.Close()) })
	assert.Equal(t, http.StatusUnauthorized, unauthenticated.StatusCode)
	assert.Equal(t, 1, backendHits)
	assert.Zero(t, wsHubHits)

	inactiveReq, err := http.NewRequestWithContext(t.Context(), http.MethodPost, server.URL+"/ws/ticket", nil)
	require.NoError(t, err)
	inactiveReq.Header.Set("Authorization", "Bearer "+signRouteBranchToken(t, userID, jti, false))
	inactiveResponse, err := server.Client().Do(inactiveReq)
	require.NoError(t, err)
	require.NotNil(t, inactiveResponse)
	t.Cleanup(func() { require.NoError(t, inactiveResponse.Body.Close()) })
	assert.Equal(t, http.StatusForbidden, inactiveResponse.StatusCode)
	assert.Equal(t, 1, backendHits)
	assert.Zero(t, wsHubHits)

	getReq, err := http.NewRequestWithContext(t.Context(), http.MethodGet, server.URL+"/ws/ticket", nil)
	require.NoError(t, err)
	getReq.Header.Set("Authorization", "Bearer "+token)
	getResponse, err := server.Client().Do(getReq)
	require.NoError(t, err)
	require.NotNil(t, getResponse)
	t.Cleanup(func() { require.NoError(t, getResponse.Body.Close()) })
	assert.Equal(t, http.StatusMethodNotAllowed, getResponse.StatusCode)
	assert.Equal(t, 2, backendHits)
	assert.Zero(t, wsHubHits)

	wsReq, err := http.NewRequestWithContext(t.Context(), http.MethodGet, server.URL+"/ws/chat", nil)
	require.NoError(t, err)
	wsResponse, err := server.Client().Do(wsReq)
	require.NoError(t, err)
	require.NotNil(t, wsResponse)
	t.Cleanup(func() { require.NoError(t, wsResponse.Body.Close()) })
	assert.Equal(t, http.StatusTeapot, wsResponse.StatusCode)
	assert.Equal(t, 1, wsHubHits)

	preflight, err := http.NewRequestWithContext(t.Context(), http.MethodOptions, server.URL+"/ws/ticket", nil)
	require.NoError(t, err)
	preflight.Header.Set("Origin", "http://localhost")
	preflight.Header.Set("Access-Control-Request-Method", http.MethodPost)
	preflight.Header.Set("Access-Control-Request-Headers", "accept,accept-language,cache-control,content-language,idempotency-key,if-none-match,x-csrf-token,x-requested-with,if-match")
	preflightResponse, err := server.Client().Do(preflight)
	require.NoError(t, err)
	require.NotNil(t, preflightResponse)
	t.Cleanup(func() { require.NoError(t, preflightResponse.Body.Close()) })
	assert.Equal(t, http.StatusNoContent, preflightResponse.StatusCode)
	rawAllowed := preflightResponse.Header.Get("Access-Control-Allow-Headers")
	allowedHeaders := strings.ToLower(rawAllowed)
	allowed := make(map[string]bool)
	for _, token := range strings.Split(rawAllowed, ",") {
		name := strings.ToLower(strings.TrimSpace(token))
		if name != "" {
			allowed[name] = true
		}
	}
	for _, want := range []string{
		"accept",
		"accept-language",
		"cache-control",
		"content-language",
		"idempotency-key",
		"if-none-match",
		"x-csrf-token",
		"x-requested-with",
		"if-match",
	} {
		assert.True(t, allowed[want], "expected allowed CORS header %q in %q", want, rawAllowed)
	}
	assert.NotContains(t, allowedHeaders, "x-tenant-id")
	assert.NotContains(t, allowedHeaders, strings.ToLower(pb.ProcessingCapabilityHeader))

	assert.Equal(t, 2, backendHits)
	assert.Equal(t, 1, wsHubHits)

	forbiddenPreflight, err := http.NewRequestWithContext(
		t.Context(),
		http.MethodOptions,
		server.URL+"/ws/ticket",
		nil,
	)
	require.NoError(t, err)
	forbiddenPreflight.Header.Set("Origin", "https://evil.example")
	forbiddenPreflight.Header.Set("Access-Control-Request-Method", http.MethodPost)
	forbiddenResponse, err := server.Client().Do(forbiddenPreflight)
	require.NoError(t, err)
	require.NotNil(t, forbiddenResponse)
	t.Cleanup(func() { require.NoError(t, forbiddenResponse.Body.Close()) })
	assert.Equal(t, http.StatusForbidden, forbiddenResponse.StatusCode)
	assert.Empty(t, forbiddenResponse.Header.Get("Access-Control-Allow-Origin"))
	assert.Equal(t, 2, backendHits)
	assert.Equal(t, 1, wsHubHits)
}

func TestSetupRouter_RedisStartupFailureFailsAuthClosedAndKeepsRateLimit(t *testing.T) {
	backendHits := 0
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		backendHits++
		w.WriteHeader(http.StatusNoContent)
	}))
	t.Cleanup(backend.Close)

	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	cfg := &config.Config{
		BackendURL:         backend.URL,
		WsHubURL:           backend.URL,
		RedisURL:           "",
		RevocationRedisURL: "not-a-redis-url",
		JWTSecret:          routeBranchJWTSecret,
		AllowedOrigins:     []string{"http://localhost"},
		InternalHMACSecret: "route-branch-internal-secret",
	}
	router, err := setupRouter(cfg, slog.New(slog.NewTextHandler(io.Discard, nil)), nil, nil, ctx)
	require.NoError(t, err)

	protected := httptest.NewRequestWithContext(t.Context(), http.MethodPost, "/ws/ticket", nil)
	protected.Header.Set(
		"Authorization",
		"Bearer "+signRouteBranchToken(t, "user-redis-down", "jti-redis-down", true),
	)
	protectedRecorder := httptest.NewRecorder()
	router.ServeHTTP(protectedRecorder, protected)
	assert.Equal(t, http.StatusServiceUnavailable, protectedRecorder.Code)
	assert.Zero(t, backendHits)

	for requestNumber := 1; requestNumber <= 3; requestNumber++ {
		recorder := httptest.NewRecorder()
		request := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/public-fallback", nil)
		router.ServeHTTP(recorder, request)
		if requestNumber <= 2 {
			assert.Equal(t, http.StatusNoContent, recorder.Code)
			continue
		}
		assert.Equal(t, http.StatusTooManyRequests, recorder.Code)
		assert.Equal(t, "60", recorder.Header().Get("Retry-After"))
	}
	assert.Equal(t, 2, backendHits)
}

func TestSetupRouter_RateLimitOutageDoesNotDisableIndependentRevocationStore(t *testing.T) {
	backendHits := 0
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		backendHits++
		w.WriteHeader(http.StatusNoContent)
	}))
	t.Cleanup(backend.Close)

	revocationRedis := miniredis.RunT(t)
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	cfg := &config.Config{
		BackendURL:         backend.URL,
		WsHubURL:           backend.URL,
		RedisURL:           "redis://127.0.0.1:1",
		RevocationRedisURL: "redis://" + revocationRedis.Addr(),
		JWTSecret:          routeBranchJWTSecret,
		AllowedOrigins:     []string{"http://localhost"},
		InternalHMACSecret: "route-branch-internal-secret",
		RateLimitRPS:       100,
		RateLimitBurst:     200,
	}

	router, err := setupRouter(
		cfg,
		slog.New(slog.NewTextHandler(io.Discard, nil)),
		nil,
		nil,
		ctx,
	)
	require.NoError(t, err)

	request := httptest.NewRequestWithContext(t.Context(), http.MethodPost, "/ws/ticket", nil)
	request.Header.Set(
		"Authorization",
		"Bearer "+signRouteBranchToken(t, "user-rate-limit-down", "jti-rate-limit-down", true),
	)
	recorder := httptest.NewRecorder()
	router.ServeHTTP(recorder, request)

	assert.Equal(t, http.StatusNoContent, recorder.Code)
	assert.Equal(t, 1, backendHits)
}

func TestSetupRouter_RevocationStoreFailureRemainsFailClosed(t *testing.T) {
	rateLimitRedis := miniredis.RunT(t)
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	cfg := &config.Config{
		BackendURL:         "http://127.0.0.1:1",
		WsHubURL:           "http://127.0.0.1:1",
		RedisURL:           "redis://" + rateLimitRedis.Addr(),
		RevocationRedisURL: "not-a-redis-url",
		JWTSecret:          routeBranchJWTSecret,
		AllowedOrigins:     []string{"http://localhost"},
		InternalHMACSecret: "route-branch-internal-secret",
		RateLimitRPS:       100,
		RateLimitBurst:     200,
	}

	router, err := setupRouter(
		cfg,
		slog.New(slog.NewTextHandler(io.Discard, nil)),
		nil,
		nil,
		ctx,
	)
	require.NoError(t, err)

	request := httptest.NewRequestWithContext(t.Context(), http.MethodPost, "/ws/ticket", nil)
	request.Header.Set(
		"Authorization",
		"Bearer "+signRouteBranchToken(t, "user-revocation-down", "jti-revocation-down", true),
	)
	recorder := httptest.NewRecorder()
	router.ServeHTTP(recorder, request)

	assert.Equal(t, http.StatusServiceUnavailable, recorder.Code)
}

func TestSetupRouter_RevocationDBIsIndependentFromRateLimitDB(t *testing.T) {
	backendHits := 0
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		backendHits++
		w.WriteHeader(http.StatusNoContent)
	}))
	t.Cleanup(backend.Close)

	redisServer := miniredis.RunT(t)
	seedClient := redis.NewClient(&redis.Options{Addr: redisServer.Addr(), DB: 0})
	t.Cleanup(func() { require.NoError(t, seedClient.Close()) })
	const revokedJTI = "jti-in-canonical-db-zero"
	require.NoError(
		t,
		seedClient.Set(t.Context(), "revoked:jti:"+revokedJTI, "1", time.Hour).Err(),
	)

	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	cfg := &config.Config{
		BackendURL:         backend.URL,
		WsHubURL:           backend.URL,
		RedisURL:           "redis://" + redisServer.Addr() + "/3",
		RevocationRedisURL: "redis://" + redisServer.Addr() + "/0",
		JWTSecret:          routeBranchJWTSecret,
		AllowedOrigins:     []string{"http://localhost"},
		InternalHMACSecret: "route-branch-internal-secret",
		RateLimitRPS:       100,
		RateLimitBurst:     200,
	}

	router, err := setupRouter(
		cfg,
		slog.New(slog.NewTextHandler(io.Discard, nil)),
		nil,
		nil,
		ctx,
	)
	require.NoError(t, err)

	request := httptest.NewRequestWithContext(t.Context(), http.MethodPost, "/ws/ticket", nil)
	request.Header.Set(
		"Authorization",
		"Bearer "+signRouteBranchToken(t, "user-revoked-db-zero", revokedJTI, true),
	)
	recorder := httptest.NewRecorder()
	router.ServeHTTP(recorder, request)

	assert.Equal(t, http.StatusUnauthorized, recorder.Code)
	assert.Zero(t, backendHits)
}

func TestSetupRouter_CampusConfigIsPublicOnlyForExactGet(t *testing.T) {
	var forwardedMu sync.Mutex
	var forwarded []string
	forwardedSnapshot := func() []string {
		forwardedMu.Lock()
		defer forwardedMu.Unlock()
		return append([]string(nil), forwarded...)
	}
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		forwardedMu.Lock()
		forwarded = append(forwarded, r.Method+" "+r.URL.Path)
		forwardedMu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = io.WriteString(w, `{"timezone":"Europe/Istanbul"}`)
	}))
	t.Cleanup(backend.Close)

	router, cancel := newRouteBranchRouterWithUpstreams(t, backend.URL, "http://127.0.0.1:1")
	t.Cleanup(cancel)

	recorder := httptest.NewRecorder()
	router.ServeHTTP(recorder, httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/api/v1/campus/config", nil))
	assert.Equal(t, http.StatusOK, recorder.Code, "the exact public campus config GET should reach the backend without a JWT")
	assert.JSONEq(t, `{"timezone":"Europe/Istanbul"}`, recorder.Body.String())
	assert.Equal(t, []string{"GET /api/v1/campus/config"}, forwardedSnapshot())

	for _, probe := range []struct {
		method         string
		path           string
		malformedToken bool
	}{
		{method: http.MethodGet, path: "/api/v1/campus/config/"},
		{method: http.MethodGet, path: "/api/v1/campus/config/descendant"},
		{method: http.MethodGet, path: "/api/v1/campus/config-extra"},
		{method: http.MethodPost, path: "/api/v1/campus/config"},
		{method: http.MethodHead, path: "/api/v1/campus/config"},
		{method: http.MethodGet, path: "/api/v1/campus/config/descendant", malformedToken: true},
		{method: http.MethodGet, path: "/api/v1/admin/users", malformedToken: true},
	} {
		request := httptest.NewRequestWithContext(t.Context(), probe.method, probe.path, nil)
		if probe.malformedToken {
			request.Header.Set("Authorization", "Bearer definitely-not-a-jwt")
		}
		protected := httptest.NewRecorder()
		router.ServeHTTP(protected, request)
		assert.Equal(t, http.StatusUnauthorized, protected.Code, probe.method+" "+probe.path)
		assert.Equal(t, []string{"GET /api/v1/campus/config"}, forwardedSnapshot(), "protected routes must not reach the backend")
	}

	for _, unroutedAPIPath := range []string{"/api", "/API/v1/unknown", "/api/v2/unknown", "/api/admin/users", "/api/public/config"} {
		recorder := httptest.NewRecorder()
		router.ServeHTTP(recorder, httptest.NewRequestWithContext(t.Context(), http.MethodGet, unroutedAPIPath, nil))
		assert.Equal(t, http.StatusNotFound, recorder.Code, unroutedAPIPath)
		assert.Equal(t, []string{"GET /api/v1/campus/config"}, forwardedSnapshot(), "unrouted API paths must not reach the backend")
	}
}

func TestSetupRouter_NoRouteBlocksPathConfusionAndAllowsSPARoutes(t *testing.T) {
	var forwardedMu sync.Mutex
	var forwarded []string
	forwardedSnapshot := func() []string {
		forwardedMu.Lock()
		defer forwardedMu.Unlock()
		return append([]string(nil), forwarded...)
	}
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		forwardedMu.Lock()
		forwarded = append(forwarded, r.Method+" "+r.URL.Path)
		forwardedMu.Unlock()
		w.WriteHeader(http.StatusNoContent)
	}))
	t.Cleanup(backend.Close)

	router, cancel := newRouteBranchRouterWithUpstreams(t, backend.URL, "http://127.0.0.1:1")
	t.Cleanup(cancel)

	blockedTargets := []string{
		"/static/../api/v1/users/me",
		"/health/../api/v1/users/me",
		"/foo/../graphql",
		`/assets/..\api/v1/users/me`,
		"/api/..",
		"/graphql",
		"/GraphQL/playground",
		"/events/./details",
	}
	for _, target := range blockedTargets {
		recorder := httptest.NewRecorder()
		req := httptest.NewRequestWithContext(t.Context(), http.MethodGet, target, nil)
		router.ServeHTTP(recorder, req)
		assert.Equal(t, http.StatusNotFound, recorder.Code, target)
		assert.JSONEq(t, `{"error":"endpoint not found"}`, recorder.Body.String(), target)
	}
	assert.Empty(t, forwardedSnapshot(), "unsafe/API/GraphQL NoRoute targets must never reach the backend")

	// Also verify double-slash and empty paths directly on URL.Path.
	for _, rawPath := range []string{"//api/v1/users/me", ""} {
		recorder := httptest.NewRecorder()
		req := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/placeholder", nil)
		req.URL.Path = rawPath
		router.ServeHTTP(recorder, req)
		assert.Equal(t, http.StatusNotFound, recorder.Code, rawPath)
		assert.JSONEq(t, `{"error":"endpoint not found"}`, recorder.Body.String(), rawPath)
	}
	assert.Empty(t, forwardedSnapshot())

	for _, spaRoute := range []string{"/", "/events", "/schedule", "/assets/app.js"} {
		recorder := httptest.NewRecorder()
		req := httptest.NewRequestWithContext(t.Context(), http.MethodGet, spaRoute, nil)
		router.ServeHTTP(recorder, req)
		assert.Equal(t, http.StatusNoContent, recorder.Code, spaRoute)
	}
	assert.Equal(t, []string{
		"GET /",
		"GET /events",
		"GET /schedule",
		"GET /assets/app.js",
	}, forwardedSnapshot())
}

func TestSetupRouter_CORSExposesRateLimitAndRetryAfterHeaders(t *testing.T) {
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusNoContent)
	}))
	t.Cleanup(backend.Close)

	redisServer := miniredis.RunT(t)
	ctx, cancel := context.WithCancel(context.Background())
	lifecycle := &routerLifecycle{}
	t.Cleanup(func() { assert.NoError(t, lifecycle.Close()) })
	t.Cleanup(cancel)

	cfg := &config.Config{
		BackendURL:         backend.URL,
		WsHubURL:           "http://127.0.0.1:1",
		JWTSecret:          routeBranchJWTSecret,
		AllowedOrigins:     []string{"http://localhost"},
		InternalHMACSecret: "route-branch-internal-secret",
		RedisURL:           "redis://" + redisServer.Addr(),
		RevocationRedisURL: "redis://" + redisServer.Addr(),
		RateLimitRPS:       100,
		RateLimitBurst:     200,
	}

	router, err := setupRouter(
		cfg,
		slog.New(slog.NewTextHandler(io.Discard, nil)),
		nil,
		nil,
		ctx,
		lifecycle,
	)
	require.NoError(t, err)

	recorder := httptest.NewRecorder()
	req := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/api/v1/campus/config", nil)
	req.Header.Set("Origin", "http://localhost")
	router.ServeHTTP(recorder, req)

	rawExpose := recorder.Header().Get("Access-Control-Expose-Headers")
	exposed := make(map[string]bool)
	for _, token := range strings.Split(rawExpose, ",") {
		name := strings.ToLower(strings.TrimSpace(token))
		if name != "" {
			exposed[name] = true
		}
	}
	for _, want := range []string{
		"etag",
		"x-request-id",
		"x-trace-id",
		"x-ratelimit-limit",
		"x-ratelimit-remaining",
		"x-ratelimit-reset",
		"retry-after",
		"ratelimit-limit",
		"ratelimit-remaining",
		"ratelimit-reset",
		"ratelimit-policy",
	} {
		assert.True(t, exposed[want], "expected exposed CORS header %q in %q", want, rawExpose)
	}
}
