// Package contracts_test verifies the HTTP API contract exposed by real
// gateway handlers and middleware using net/http/httptest and an in-process
// miniredis revocation store.
//
// Run:
//
//	go test ./internal/contracts/... -v -count=1
package contracts_test

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"
	"github.com/gin-gonic/gin"
	"github.com/golang-jwt/jwt/v5"
	"github.com/redis/go-redis/v9"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"github.com/university-ecosystem/gateway/internal/handlers"
	"github.com/university-ecosystem/gateway/middleware"
)

func randomTestBytes(t *testing.T, size int) []byte {
	t.Helper()
	buf := make([]byte, size)
	_, err := rand.Read(buf)
	require.NoError(t, err)
	return buf
}

func signTestJWT(t *testing.T, secret string, claims middleware.Claims) string {
	t.Helper()
	if len(claims.Audience) == 0 {
		claims.Audience = jwt.ClaimStrings{middleware.DefaultJWTAudience}
	}
	if claims.Issuer == "" {
		claims.Issuer = middleware.DefaultJWTIssuer
	}
	token := jwt.NewWithClaims(jwt.SigningMethodHS256, claims)
	signed, err := token.SignedString([]byte(secret))
	require.NoError(t, err)
	return signed
}

func expectedInternalSignature(secret []byte, userID, sessionID, tenantID string) string {
	mac := hmac.New(sha256.New, secret)
	if tenantID != "" {
		mac.Write([]byte(userID + ":" + sessionID + ":" + tenantID))
	} else {
		mac.Write([]byte(userID + ":" + sessionID))
	}
	return hex.EncodeToString(mac.Sum(nil))
}

func newTestRevocationClient(t *testing.T) *redis.Client {
	t.Helper()
	mr := miniredis.RunT(t)
	client := redis.NewClient(&redis.Options{Addr: mr.Addr()})
	t.Cleanup(func() {
		assert.NoError(t, client.Close())
	})
	require.NoError(t, client.Ping(t.Context()).Err())
	return client
}

func newTestProxy(t *testing.T, backendURL string) *httputil.ReverseProxy {
	t.Helper()
	target, err := url.Parse(backendURL)
	require.NoError(t, err)
	return httputil.NewSingleHostReverseProxy(target)
}

func assertUnauthorizedProblem(t *testing.T, resp *http.Response, wantType, wantDetail, wantInstance string) {
	t.Helper()
	assert.Equal(t, http.StatusUnauthorized, resp.StatusCode)
	assert.Equal(t, "application/problem+json", resp.Header.Get("Content-Type"))

	var problem middleware.ProblemDetail
	require.NoError(t, json.NewDecoder(resp.Body).Decode(&problem))
	assert.Equal(t, wantType, problem.Type)
	assert.Equal(t, "Unauthorized", problem.Title)
	assert.Equal(t, http.StatusUnauthorized, problem.Status)
	assert.Equal(t, wantDetail, problem.Detail)
	assert.Equal(t, wantInstance, problem.Instance)
}

func TestGatewayContract_HealthEndpoint(t *testing.T) {
	gin.SetMode(gin.TestMode)
	router := gin.New()
	router.GET("/health", handlers.HealthHandler)

	server := httptest.NewServer(router)
	defer server.Close()

	req, err := http.NewRequestWithContext(t.Context(), http.MethodGet, server.URL+"/health", nil)
	require.NoError(t, err)
	resp, err := server.Client().Do(req)
	require.NoError(t, err)
	require.NotNil(t, resp)
	defer func() { require.NoError(t, resp.Body.Close()) }()

	assert.Equal(t, http.StatusOK, resp.StatusCode)
	assert.True(t, strings.HasPrefix(resp.Header.Get("Content-Type"), "application/json"))

	var body map[string]any
	require.NoError(t, json.NewDecoder(resp.Body).Decode(&body))
	assert.Equal(t, "healthy", body["status"])
	assert.Equal(t, "gateway", body["service"])
}

func TestGatewayContract_WSTicketEndpoint(t *testing.T) {
	gin.SetMode(gin.TestMode)

	jwtSecret := hex.EncodeToString(randomTestBytes(t, 32))
	internalSecret := randomTestBytes(t, 32)
	issuedTicket := hex.EncodeToString(randomTestBytes(t, 32))

	var (
		backendHits atomic.Int32
		headerMu    sync.Mutex
		lastHeaders http.Header
	)
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		backendHits.Add(1)
		headerMu.Lock()
		lastHeaders = r.Header.Clone()
		headerMu.Unlock()

		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusCreated)
		if err := json.NewEncoder(w).Encode(map[string]any{
			"ticket":     issuedTicket,
			"expires_in": 15,
		}); err != nil {
			t.Errorf("encode ticket response: %v", err)
		}
	}))
	defer backend.Close()

	rdb := newTestRevocationClient(t)
	require.NoError(t, rdb.Set(t.Context(), "revoked:jti:jti-revoked", "1", 0).Err())

	jwtMiddleware := middleware.NewJWTMiddlewareWithConfigAndIssuer(
		jwtSecret,
		"",
		rdb,
		middleware.DefaultL1CacheConfig(),
		middleware.DefaultJWTAudience,
		middleware.DefaultJWTIssuer,
	)

	router := gin.New()
	router.POST("/ws/ticket", jwtMiddleware.Validate(t.Context()), handlers.ProxyHandler(newTestProxy(t, backend.URL), internalSecret))

	server := httptest.NewServer(router)
	defer server.Close()

	now := time.Now()
	postTicket := func(t *testing.T, targetURL, authHeader string) *http.Response {
		t.Helper()
		req, err := http.NewRequestWithContext(t.Context(), http.MethodPost, targetURL+"/ws/ticket", nil)
		require.NoError(t, err)
		if authHeader != "" {
			req.Header.Set("Authorization", authHeader)
		}
		resp, err := server.Client().Do(req)
		require.NoError(t, err)
		return resp
	}

	t.Run("missing Authorization header returns RFC 7807 401", func(t *testing.T) {
		before := backendHits.Load()
		resp := postTicket(t, server.URL, "")
		defer func() { require.NoError(t, resp.Body.Close()) }()

		assertUnauthorizedProblem(
			t,
			resp,
			"https://api.university.edu/probs/unauthorized",
			"missing authorization header",
			"/ws/ticket",
		)
		assert.Equal(t, before, backendHits.Load())
	})

	t.Run("non-Bearer Authorization format returns RFC 7807 401", func(t *testing.T) {
		before := backendHits.Load()
		resp := postTicket(t, server.URL, "Basic dXNlcjpwYXNz")
		defer func() { require.NoError(t, resp.Body.Close()) }()

		assertUnauthorizedProblem(
			t,
			resp,
			"https://api.university.edu/probs/unauthorized",
			"missing authorization header",
			"/ws/ticket",
		)
		assert.Equal(t, before, backendHits.Load())
	})

	t.Run("invalid Bearer token returns RFC 7807 401", func(t *testing.T) {
		before := backendHits.Load()
		resp := postTicket(t, server.URL, "Bearer invalid")
		defer func() { require.NoError(t, resp.Body.Close()) }()

		assertUnauthorizedProblem(
			t,
			resp,
			"https://api.university.edu/probs/invalid-token",
			"invalid token",
			"/ws/ticket",
		)
		assert.Equal(t, before, backendHits.Load())
	})

	t.Run("revoked Bearer token returns RFC 7807 401", func(t *testing.T) {
		before := backendHits.Load()
		token := signTestJWT(t, jwtSecret, middleware.Claims{
			RegisteredClaims: jwt.RegisteredClaims{
				ID:        "jti-revoked",
				IssuedAt:  jwt.NewNumericDate(now.Add(-time.Minute)),
				ExpiresAt: jwt.NewNumericDate(now.Add(time.Hour)),
			},
			UserID:   "550e8400-e29b-41d4-a716-446655440000",
			IsActive: true,
		})
		resp := postTicket(t, server.URL, "Bearer "+token)
		defer func() { require.NoError(t, resp.Body.Close()) }()

		assertUnauthorizedProblem(
			t,
			resp,
			"https://api.university.edu/probs/session-revoked",
			"session expired or revoked",
			"/ws/ticket",
		)
		assert.Equal(t, before, backendHits.Load())
	})

	t.Run("inactive user returns 403", func(t *testing.T) {
		before := backendHits.Load()
		token := signTestJWT(t, jwtSecret, middleware.Claims{
			RegisteredClaims: jwt.RegisteredClaims{
				ID:        "jti-inactive",
				IssuedAt:  jwt.NewNumericDate(now.Add(-time.Minute)),
				ExpiresAt: jwt.NewNumericDate(now.Add(time.Hour)),
			},
			UserID:   "550e8400-e29b-41d4-a716-446655440000",
			IsActive: false,
		})
		resp := postTicket(t, server.URL, "Bearer "+token)
		defer func() { require.NoError(t, resp.Body.Close()) }()

		assert.Equal(t, http.StatusForbidden, resp.StatusCode)
		var body map[string]string
		require.NoError(t, json.NewDecoder(resp.Body).Decode(&body))
		assert.Equal(t, "user account is not active", body["error"])
		assert.Equal(t, before, backendHits.Load())
	})

	t.Run("unavailable revocation store fails closed with 503", func(t *testing.T) {
		before := backendHits.Load()
		offlineJWT := middleware.NewJWTMiddlewareWithConfigAndIssuer(
			jwtSecret,
			"",
			nil,
			middleware.DefaultL1CacheConfig(),
			middleware.DefaultJWTAudience,
			middleware.DefaultJWTIssuer,
		)
		offlineRouter := gin.New()
		offlineRouter.POST("/ws/ticket", offlineJWT.Validate(t.Context()), handlers.ProxyHandler(newTestProxy(t, backend.URL), internalSecret))
		offlineServer := httptest.NewServer(offlineRouter)
		defer offlineServer.Close()

		token := signTestJWT(t, jwtSecret, middleware.Claims{
			RegisteredClaims: jwt.RegisteredClaims{
				ID:        "jti-offline",
				IssuedAt:  jwt.NewNumericDate(now.Add(-time.Minute)),
				ExpiresAt: jwt.NewNumericDate(now.Add(time.Hour)),
			},
			UserID:   "550e8400-e29b-41d4-a716-446655440000",
			IsActive: true,
		})
		resp := postTicket(t, offlineServer.URL, "Bearer "+token)
		defer func() { require.NoError(t, resp.Body.Close()) }()

		assert.Equal(t, http.StatusServiceUnavailable, resp.StatusCode)
		var body map[string]string
		require.NoError(t, json.NewDecoder(resp.Body).Decode(&body))
		assert.Equal(t, "session verification temporarily unavailable", body["error"])
		assert.Equal(t, before, backendHits.Load())
	})

	t.Run("valid Bearer token proxies ticket with signed identity headers", func(t *testing.T) {
		const (
			userID    = "550e8400-e29b-41d4-a716-446655440000"
			sessionID = "jti-ticket-valid"
		)
		before := backendHits.Load()
		token := signTestJWT(t, jwtSecret, middleware.Claims{
			RegisteredClaims: jwt.RegisteredClaims{
				ID:        sessionID,
				IssuedAt:  jwt.NewNumericDate(now.Add(-time.Minute)),
				ExpiresAt: jwt.NewNumericDate(now.Add(time.Hour)),
			},
			UserID:   userID,
			IsActive: true,
		})
		resp := postTicket(t, server.URL, "Bearer "+token)
		defer func() { require.NoError(t, resp.Body.Close()) }()

		require.Equal(t, http.StatusCreated, resp.StatusCode)
		assert.Equal(t, before+1, backendHits.Load())

		headerMu.Lock()
		captured := lastHeaders.Clone()
		headerMu.Unlock()
		assert.Equal(t, userID, captured.Get("X-User-ID"))
		assert.Equal(t, sessionID, captured.Get("X-Session-ID"))
		assert.True(t, middleware.ValidRequestID(captured.Get("X-Request-ID")))
		assert.Equal(
			t,
			expectedInternalSignature(internalSecret, userID, sessionID, ""),
			captured.Get("X-Internal-Signature"),
		)

		var body map[string]any
		require.NoError(t, json.NewDecoder(resp.Body).Decode(&body))
		ticket, ok := body["ticket"].(string)
		require.True(t, ok)
		assert.Equal(t, issuedTicket, ticket)
		assert.Len(t, ticket, 64)
		assert.Regexp(t, `^[0-9a-f]{64}$`, ticket)
		assert.Equal(t, float64(15), body["expires_in"])
	})
}

func TestGatewayContract_HeaderInjection(t *testing.T) {
	gin.SetMode(gin.TestMode)

	jwtSecret := hex.EncodeToString(randomTestBytes(t, 32))
	internalSecret := randomTestBytes(t, 32)

	var (
		headerMu    sync.Mutex
		lastHeaders http.Header
	)
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		headerMu.Lock()
		lastHeaders = r.Header.Clone()
		headerMu.Unlock()

		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		if _, err := w.Write([]byte(`{"received":true}`)); err != nil {
			t.Errorf("write backend response: %v", err)
		}
	}))
	defer backend.Close()

	rdb := newTestRevocationClient(t)
	jwtMiddleware := middleware.NewJWTMiddlewareWithConfigAndIssuer(
		jwtSecret,
		"",
		rdb,
		middleware.DefaultL1CacheConfig(),
		middleware.DefaultJWTAudience,
		middleware.DefaultJWTIssuer,
	)
	proxy := newTestProxy(t, backend.URL)

	router := gin.New()
	router.GET("/api/v1/courses", jwtMiddleware.Validate(t.Context()), handlers.ProxyHandler(proxy, internalSecret))
	router.GET("/api/v1/news", jwtMiddleware.Optional(t.Context()), handlers.ProxyHandler(proxy, internalSecret))

	server := httptest.NewServer(router)
	defer server.Close()

	now := time.Now()

	t.Run("anonymous optional route strips forged client identity headers", func(t *testing.T) {
		const badRequestID = "not-a-uuid"
		req, err := http.NewRequestWithContext(t.Context(), http.MethodGet, server.URL+"/api/v1/news", nil)
		require.NoError(t, err)
		req.Header.Set("X-User-ID", "forged-user")
		req.Header.Set("X-Session-ID", "forged-session")
		req.Header.Set("X-Tenant-ID", "forged-tenant")
		req.Header.Set("X-Internal-Signature", "forged-signature")
		req.Header.Set("X-Request-ID", badRequestID)

		resp, err := server.Client().Do(req)
		require.NoError(t, err)
		defer func() { require.NoError(t, resp.Body.Close()) }()

		assert.Equal(t, http.StatusOK, resp.StatusCode)
		headerMu.Lock()
		captured := lastHeaders.Clone()
		headerMu.Unlock()
		assert.Empty(t, captured.Get("X-User-ID"))
		assert.Empty(t, captured.Get("X-Session-ID"))
		assert.Empty(t, captured.Get("X-Tenant-ID"))
		assert.Empty(t, captured.Get("X-Internal-Signature"))
		assert.NotEqual(t, badRequestID, captured.Get("X-Request-ID"))
		assert.True(t, middleware.ValidRequestID(captured.Get("X-Request-ID")))
	})

	t.Run("authenticated route overrides forged headers and signs tenant claims", func(t *testing.T) {
		const (
			userID       = "550e8400-e29b-41d4-a716-446655440000"
			sessionID    = "jti-courses-tenant"
			tenantID     = "tenant-verified"
			badRequestID = "malformed-request-id"
		)
		token := signTestJWT(t, jwtSecret, middleware.Claims{
			RegisteredClaims: jwt.RegisteredClaims{
				ID:        sessionID,
				IssuedAt:  jwt.NewNumericDate(now.Add(-time.Minute)),
				ExpiresAt: jwt.NewNumericDate(now.Add(time.Hour)),
			},
			UserID:   userID,
			IsActive: true,
			TenantID: tenantID,
		})
		req, err := http.NewRequestWithContext(t.Context(), http.MethodGet, server.URL+"/api/v1/courses", nil)
		require.NoError(t, err)
		req.Header.Set("Authorization", "Bearer "+token)
		req.Header.Set("X-User-ID", "forged-user")
		req.Header.Set("X-Session-ID", "forged-session")
		req.Header.Set("X-Tenant-ID", "forged-tenant")
		req.Header.Set("X-Internal-Signature", "forged-signature")
		req.Header.Set("X-Request-ID", badRequestID)

		resp, err := server.Client().Do(req)
		require.NoError(t, err)
		defer func() { require.NoError(t, resp.Body.Close()) }()

		assert.Equal(t, http.StatusOK, resp.StatusCode)
		headerMu.Lock()
		captured := lastHeaders.Clone()
		headerMu.Unlock()
		assert.Equal(t, userID, captured.Get("X-User-ID"))
		assert.Equal(t, sessionID, captured.Get("X-Session-ID"))
		assert.Equal(t, tenantID, captured.Get("X-Tenant-ID"))
		assert.Equal(
			t,
			expectedInternalSignature(internalSecret, userID, sessionID, tenantID),
			captured.Get("X-Internal-Signature"),
		)
		assert.NotEqual(t, badRequestID, captured.Get("X-Request-ID"))
		assert.True(t, middleware.ValidRequestID(captured.Get("X-Request-ID")))
	})

	t.Run("authenticated route without tenant ignores forged tenant header and preserves valid request ID", func(t *testing.T) {
		const (
			userID    = "550e8400-e29b-41d4-a716-446655440000"
			sessionID = "jti-courses-no-tenant"
			requestID = "a1b2c3d4-e5f6-4890-abcd-ef1234567890"
		)
		token := signTestJWT(t, jwtSecret, middleware.Claims{
			RegisteredClaims: jwt.RegisteredClaims{
				ID:        sessionID,
				IssuedAt:  jwt.NewNumericDate(now.Add(-time.Minute)),
				ExpiresAt: jwt.NewNumericDate(now.Add(time.Hour)),
			},
			UserID:   userID,
			IsActive: true,
		})
		req, err := http.NewRequestWithContext(t.Context(), http.MethodGet, server.URL+"/api/v1/courses", nil)
		require.NoError(t, err)
		req.Header.Set("Authorization", "Bearer "+token)
		req.Header.Set("X-Tenant-ID", "forged-tenant")
		req.Header.Set("X-Request-ID", requestID)

		resp, err := server.Client().Do(req)
		require.NoError(t, err)
		defer func() { require.NoError(t, resp.Body.Close()) }()

		assert.Equal(t, http.StatusOK, resp.StatusCode)
		headerMu.Lock()
		captured := lastHeaders.Clone()
		headerMu.Unlock()
		assert.Equal(t, userID, captured.Get("X-User-ID"))
		assert.Equal(t, sessionID, captured.Get("X-Session-ID"))
		assert.Empty(t, captured.Get("X-Tenant-ID"))
		assert.Equal(
			t,
			expectedInternalSignature(internalSecret, userID, sessionID, ""),
			captured.Get("X-Internal-Signature"),
		)
		assert.Equal(t, requestID, captured.Get("X-Request-ID"))
	})
}
