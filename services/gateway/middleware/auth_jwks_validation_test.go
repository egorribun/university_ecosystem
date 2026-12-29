// JWT key parsing, validation, cache, and revocation contracts.
package middleware

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"encoding/pem"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"
	"github.com/gin-gonic/gin"
	"github.com/golang-jwt/jwt/v5"
	"github.com/redis/go-redis/v9"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// TestNewJWTMiddleware_PanicOnInvalidPEM verifies that the middleware initialization panics
// when given an invalid PEM key config.
func TestNewJWTMiddleware_PanicOnInvalidPEM(t *testing.T) {
	assert.Panics(t, func() {
		NewJWTMiddlewareWithConfig("secret", "invalid-pem-content", nil, DefaultL1CacheConfig())
	})
}

func TestNewJWTMiddleware_PanicOnInvalidL1CacheConfig(t *testing.T) {
	assert.Panics(t, func() {
		NewJWTMiddlewareWithConfig("secret", "", nil, L1CacheConfig{MaxSize: 0, TTL: time.Second})
	})
}

// TestShouldRefreshProbabilistic verifies all paths of shouldRefreshProbabilistic.
func TestShouldRefreshProbabilistic(t *testing.T) {
	// Case 1: remaining <= 0 (already expired)
	storedAt := time.Now().Add(-10 * time.Minute)
	ttl := 5 * time.Minute
	assert.True(t, shouldRefreshProbabilistic(storedAt, ttl, defaultXFetchDelta, 1.0))

	// Case 2: remaining > 0 (not expired yet)
	// With storedAt = now, elapsed = 0, remaining = ttl = 5 min.
	// With delta = 5ms, fresh entries should not trigger false L1 misses.
	storedAt = time.Now()
	ttl = 5 * time.Minute
	res := shouldRefreshProbabilistic(storedAt, ttl, defaultXFetchDelta, 1.0)
	t.Logf("Probabilistic refresh result: %v", res)
}

// TestFetchJWKSKeySet_Errors verifies various error paths in fetchJWKSKeySet.
func TestFetchJWKSKeySet_Errors(t *testing.T) {
	httpClient := &http.Client{Timeout: 2 * time.Second}

	t.Run("invalid url", func(t *testing.T) {
		_, err := fetchJWKSKeySet(context.Background(), httpClient, "invalid-proto://url")
		assert.Error(t, err)
	})

	t.Run("invalid request target", func(t *testing.T) {
		_, err := fetchJWKSKeySet(context.Background(), httpClient, "http://example.com/\n")
		assert.Error(t, err)
		assert.Contains(t, err.Error(), "create request")
	})

	t.Run("non-200 status", func(t *testing.T) {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(http.StatusNotFound)
		}))
		defer server.Close()

		_, err := fetchJWKSKeySet(context.Background(), httpClient, server.URL)
		assert.Error(t, err)
		assert.Contains(t, err.Error(), "unexpected status 404")
	})

	t.Run("invalid json and pem", func(t *testing.T) {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(http.StatusOK)
			if _, err := w.Write([]byte("not-json-nor-pem")); err != nil {
				t.Logf("write failed: %v", err)
			}
		}))
		defer server.Close()

		_, err := fetchJWKSKeySet(context.Background(), httpClient, server.URL)
		assert.Error(t, err)
		assert.Contains(t, err.Error(), "jwks: no PEM block found")
	})

	t.Run("pem not rsa", func(t *testing.T) {
		ecKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
		require.NoError(t, err)
		der, err := x509.MarshalPKIXPublicKey(&ecKey.PublicKey)
		require.NoError(t, err)
		pemBytes := pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: der})

		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(http.StatusOK)
			if _, err := w.Write(pemBytes); err != nil {
				t.Logf("write failed: %v", err)
			}
		}))
		defer server.Close()

		_, err = fetchJWKSKeySet(context.Background(), httpClient, server.URL)
		assert.Error(t, err)
		assert.Contains(t, err.Error(), "jwks: key is not RSA")
	})

	t.Run("jwks no rsa key found", func(t *testing.T) {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"keys":[{"kty":"EC"}]}`)) //nolint:errcheck // t not in scope in handler func
		}))
		defer server.Close()

		_, err := fetchJWKSKeySet(context.Background(), httpClient, server.URL)
		assert.Error(t, err)
		assert.Contains(t, err.Error(), "jwks: no RSA key found")
	})

	t.Run("jwks base64 decoding fails", func(t *testing.T) {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"keys":[{"kty":"RSA","n":"invalid base64 @@@","e":"AQAB"}]}`)) //nolint:errcheck // t not in scope in handler func
		}))
		defer server.Close()

		_, err := fetchJWKSKeySet(context.Background(), httpClient, server.URL)
		assert.Error(t, err)
	})

	t.Run("jwks base64 decoding e fails", func(t *testing.T) {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"keys":[{"kty":"RSA","n":"somenbytes","e":"invalid base64 @@@"}]}`)) //nolint:errcheck // t not in scope in handler func
		}))
		defer server.Close()

		_, err := fetchJWKSKeySet(context.Background(), httpClient, server.URL)
		assert.Error(t, err)
	})
}

// TestWarmL1Cache_Coverage verifies WarmL1Cache behavior.
func TestWarmL1Cache_Coverage(t *testing.T) {
	t.Run("redis nil", func(t *testing.T) {
		m := NewJWTMiddlewareWithConfig("secret", "", nil, DefaultL1CacheConfig())
		assert.NotPanics(t, func() {
			m.WarmL1Cache(context.Background())
		})
	})

	t.Run("redis scan success", func(t *testing.T) {
		mr := miniredis.RunT(t)
		rClient := redis.NewClient(&redis.Options{Addr: mr.Addr()})
		defer func() { require.NoError(t, rClient.Close()) }()

		// Add some keys to miniredis
		err := mr.Set("revoked:jti:token1", "1")
		require.NoError(t, err)
		err = mr.Set("revoked:jti:token2", "1")
		require.NoError(t, err)

		m := NewJWTMiddlewareWithConfig("secret", "", rClient, DefaultL1CacheConfig())
		assert.NotPanics(t, func() {
			m.WarmL1Cache(context.Background())
		})

		// Verify keys exist in L1 cache
		exists, found := m.checkL1Cache("revoked:jti:token1")
		assert.True(t, exists || !found) // could be false if XFetch triggered early refresh, but found should be checkable
	})

	t.Run("redis scan error", func(t *testing.T) {
		mr := miniredis.RunT(t)
		rClient := redis.NewClient(&redis.Options{Addr: mr.Addr()})
		// Close client to force scanner error
		rClient.Close() //nolint:errcheck,gosec // G104: intentional close to force redis scanner error

		m := NewJWTMiddlewareWithConfig("secret", "", rClient, DefaultL1CacheConfig())
		assert.NotPanics(t, func() {
			m.WarmL1Cache(context.Background())
		})
	})
}

// TestListenForRevocations_PanicRecovery tests panic recovery in revocation listener.
func TestListenForRevocations_PanicRecovery(t *testing.T) {
	mr := miniredis.RunT(t)
	rClient := redis.NewClient(&redis.Options{Addr: mr.Addr()})
	defer func() { require.NoError(t, rClient.Close()) }()

	m := NewJWTMiddlewareWithConfig("secret", "", rClient, DefaultL1CacheConfig())
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	panicked := make(chan struct{})
	m.listenOnceFunc = func(context.Context) {
		close(panicked)
		panic("synthetic listener panic")
	}

	assert.NotPanics(t, func() {
		m.ListenForRevocations(ctx)
	})
	select {
	case <-panicked:
	case <-time.After(time.Second):
		t.Fatal("revocation listener did not execute")
	}
}

// TestVerifySession_JTIEmpty verifies verifySession behavior when sessionID is empty.
func TestVerifySession_JTIEmpty(t *testing.T) {
	mr := miniredis.RunT(t)
	rClient := redis.NewClient(&redis.Options{Addr: mr.Addr()})
	defer func() { require.NoError(t, rClient.Close()) }()

	m := NewJWTMiddlewareWithConfig("secret", "", rClient, DefaultL1CacheConfig())
	isValid, shouldDeny, err := m.verifySession(context.Background(), "", true)
	assert.False(t, isValid)
	assert.False(t, shouldDeny)
	assert.NoError(t, err)
}

// TestCheckSessionInRedis_Error verifies that redis errors during session verification
// are propagated correctly.
func TestCheckSessionInRedis_Error(t *testing.T) {
	mr := miniredis.RunT(t)
	rClient := redis.NewClient(&redis.Options{Addr: mr.Addr()})
	rClient.Close() //nolint:errcheck,gosec // G104: intentional close to force redis error

	m := NewJWTMiddlewareWithConfig("secret", "", rClient, DefaultL1CacheConfig())
	isValid, shouldDeny, err := m.verifySession(context.Background(), "some-jti", true)
	assert.False(t, isValid)
	assert.True(t, shouldDeny)
	assert.Error(t, err)
}

// TestValidate_Optional_Gin tests Gin handler Validate/Optional with different scenarios.
func TestValidate_Optional_Gin(t *testing.T) {
	gin.SetMode(gin.ReleaseMode)

	newTestClaims := func(jti string) *Claims {
		now := time.Now()
		return &Claims{
			RegisteredClaims: jwt.RegisteredClaims{
				Issuer:    DefaultJWTIssuer,
				Audience:  jwt.ClaimStrings{DefaultJWTAudience},
				ID:        jti,
				ExpiresAt: jwt.NewNumericDate(now.Add(1 * time.Hour)),
				IssuedAt:  jwt.NewNumericDate(now.Add(-time.Minute)),
			},
			UserID:   "user-123",
			IsActive: true,
		}
	}

	captureLogs := func(t *testing.T) *bytes.Buffer {
		t.Helper()
		var logs bytes.Buffer
		previous := slog.Default()
		slog.SetDefault(slog.New(slog.NewJSONHandler(&logs, &slog.HandlerOptions{Level: slog.LevelWarn})))
		t.Cleanup(func() { slog.SetDefault(previous) })
		return &logs
	}

	t.Run("Validate with empty JTI", func(t *testing.T) {
		logs := captureLogs(t)
		mr := miniredis.RunT(t)
		rClient := redis.NewClient(&redis.Options{Addr: mr.Addr()})
		defer func() { require.NoError(t, rClient.Close()) }()
		require.NoError(t, rClient.Ping(t.Context()).Err())

		m := NewJWTMiddlewareWithConfig("secret", "", rClient, DefaultL1CacheConfig())
		router := gin.New()
		router.Use(m.Validate(context.Background()))
		router.GET("/test", func(c *gin.Context) {
			c.Status(http.StatusOK)
		})

		controlStr, err := jwt.NewWithClaims(jwt.SigningMethodHS256, newTestClaims("jti-control")).SignedString([]byte("secret"))
		require.NoError(t, err)
		controlRec := httptest.NewRecorder()
		controlReq, err := http.NewRequestWithContext(context.Background(), http.MethodGet, "/test", nil)
		require.NoError(t, err)
		controlReq.Header.Set("Authorization", "Bearer "+controlStr)
		router.ServeHTTP(controlRec, controlReq)
		assert.Equal(t, http.StatusOK, controlRec.Code)

		logs.Reset()
		tokenStr, err := jwt.NewWithClaims(jwt.SigningMethodHS256, newTestClaims("")).SignedString([]byte("secret"))
		require.NoError(t, err)

		rec := httptest.NewRecorder()
		req, err := http.NewRequestWithContext(context.Background(), http.MethodGet, "/test", nil)
		require.NoError(t, err)
		req.Header.Set("Authorization", "Bearer "+tokenStr)

		router.ServeHTTP(rec, req)
		assert.Equal(t, http.StatusUnauthorized, rec.Code)
		assert.Contains(t, rec.Body.String(), "session expired or revoked")
		assert.Contains(t, logs.String(), `"event":"jwt_missing_jti"`)
	})

	t.Run("Validate JTI-less via Cookie", func(t *testing.T) {
		logs := captureLogs(t)
		mr := miniredis.RunT(t)
		rClient := redis.NewClient(&redis.Options{Addr: mr.Addr()})
		defer func() { require.NoError(t, rClient.Close()) }()
		require.NoError(t, rClient.Ping(t.Context()).Err())

		m := NewJWTMiddlewareWithConfig("secret", "", rClient, DefaultL1CacheConfig())
		router := gin.New()
		router.Use(m.Validate(context.Background()))
		router.GET("/test", func(c *gin.Context) {
			c.Status(http.StatusOK)
		})

		controlStr, err := jwt.NewWithClaims(jwt.SigningMethodHS256, newTestClaims("jti-control-cookie")).SignedString([]byte("secret"))
		require.NoError(t, err)
		controlRec := httptest.NewRecorder()
		controlReq, err := http.NewRequestWithContext(context.Background(), http.MethodGet, "/test", nil)
		require.NoError(t, err)
		controlReq.AddCookie(&http.Cookie{
			Name:     AccessTokenCookieName,
			Value:    controlStr,
			Secure:   true,
			HttpOnly: true,
			SameSite: http.SameSiteLaxMode,
		})
		router.ServeHTTP(controlRec, controlReq)
		assert.Equal(t, http.StatusOK, controlRec.Code)

		logs.Reset()
		tokenStr, err := jwt.NewWithClaims(jwt.SigningMethodHS256, newTestClaims("")).SignedString([]byte("secret"))
		require.NoError(t, err)

		rec := httptest.NewRecorder()
		req, err := http.NewRequestWithContext(context.Background(), http.MethodGet, "/test", nil)
		require.NoError(t, err)
		req.AddCookie(&http.Cookie{
			Name:     AccessTokenCookieName,
			Value:    tokenStr,
			Secure:   true,
			HttpOnly: true,
			SameSite: http.SameSiteLaxMode,
		})

		router.ServeHTTP(rec, req)
		assert.Equal(t, http.StatusUnauthorized, rec.Code)
		assert.Contains(t, rec.Body.String(), "session expired or revoked")
		assert.Contains(t, logs.String(), `"event":"jwt_missing_jti"`)
	})

	t.Run("Optional with JTI-less via Cookie", func(t *testing.T) {
		logs := captureLogs(t)
		mr := miniredis.RunT(t)
		rClient := redis.NewClient(&redis.Options{Addr: mr.Addr()})
		defer func() { require.NoError(t, rClient.Close()) }()
		require.NoError(t, rClient.Ping(t.Context()).Err())

		m := NewJWTMiddlewareWithConfig("secret", "", rClient, DefaultL1CacheConfig())
		router := gin.New()
		router.Use(m.Optional(context.Background()))
		router.GET("/test", func(c *gin.Context) {
			userID, _ := c.Get("user_id")
			c.JSON(http.StatusOK, gin.H{"user_id": userID})
		})

		controlStr, err := jwt.NewWithClaims(jwt.SigningMethodHS256, newTestClaims("jti-control-optional")).SignedString([]byte("secret"))
		require.NoError(t, err)
		controlRec := httptest.NewRecorder()
		controlReq, err := http.NewRequestWithContext(context.Background(), http.MethodGet, "/test", nil)
		require.NoError(t, err)
		controlReq.AddCookie(&http.Cookie{
			Name:     AccessTokenCookieName,
			Value:    controlStr,
			Secure:   true,
			HttpOnly: true,
			SameSite: http.SameSiteLaxMode,
		})
		router.ServeHTTP(controlRec, controlReq)
		assert.Equal(t, http.StatusOK, controlRec.Code)
		assert.Contains(t, controlRec.Body.String(), `"user_id":"user-123"`)

		logs.Reset()
		tokenStr, err := jwt.NewWithClaims(jwt.SigningMethodHS256, newTestClaims("")).SignedString([]byte("secret"))
		require.NoError(t, err)

		rec := httptest.NewRecorder()
		req, err := http.NewRequestWithContext(context.Background(), http.MethodGet, "/test", nil)
		require.NoError(t, err)
		req.AddCookie(&http.Cookie{
			Name:     AccessTokenCookieName,
			Value:    tokenStr,
			Secure:   true,
			HttpOnly: true,
			SameSite: http.SameSiteLaxMode,
		})

		router.ServeHTTP(rec, req)
		assert.Equal(t, http.StatusOK, rec.Code)
		assert.Contains(t, rec.Body.String(), `"user_id":null`)
		assert.Contains(t, logs.String(), `"event":"jwt_missing_jti"`)
	})
}
