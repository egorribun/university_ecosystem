package main

import (
	"crypto/rand"
	"crypto/rsa"
	"encoding/base64"
	"encoding/json"
	"io"
	"log/slog"
	"math/big"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"github.com/university-ecosystem/gateway/internal/config"
)

// A gateway that cannot fetch the signing keys rejects every RS256 token, so it
// must not report ready until it holds them.
func TestSetupRouter_IsNotReadyWithoutSigningKeys(t *testing.T) {
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	require.NoError(t, err)
	encode := base64.RawURLEncoding.EncodeToString
	keySet, err := json.Marshal(map[string]any{"keys": []map[string]string{{
		"kty": "RSA", "use": "sig", "alg": "RS256", "kid": "primary",
		"n": encode(key.N.Bytes()), "e": encode(big.NewInt(int64(key.E)).Bytes()),
	}}})
	require.NoError(t, err)
	var published atomic.Bool
	jwks := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		if !published.Load() {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		_, writeErr := w.Write(keySet)
		assert.NoError(t, writeErr)
	}))
	t.Cleanup(jwks.Close)

	redisServer := miniredis.RunT(t)
	cfg := &config.Config{
		BackendURL:             "http://127.0.0.1:1",
		WsHubURL:               "http://127.0.0.1:1",
		RedisURL:               "redis://" + redisServer.Addr() + "/0",
		RevocationRedisURL:     "redis://" + redisServer.Addr() + "/1",
		JWTSecret:              routeBranchJWTSecret,
		AllowedOrigins:         []string{"http://localhost"},
		RateLimitRPS:           100,
		RateLimitBurst:         200,
		FileProcessingDisabled: true,
		JWKSEndpoint:           jwks.URL,
		JWKSRefreshInterval:    1,
	}
	lifecycle := &routerLifecycle{}
	t.Cleanup(func() { assert.NoError(t, lifecycle.Close()) })
	router, err := setupRouter(cfg, slog.New(slog.NewTextHandler(io.Discard, nil)), nil, nil, t.Context(), lifecycle)
	require.NoError(t, err)

	status, degraded := readinessBody(t, router)
	assert.Equal(t, http.StatusServiceUnavailable, status)
	assert.Equal(t, []string{"jwks"}, degraded)

	published.Store(true)
	require.Eventually(t, func() bool {
		_, degraded := readinessBody(t, router)
		return len(degraded) == 0
	}, 5*time.Second, 10*time.Millisecond, "readiness must recover once the keys arrive")
}
