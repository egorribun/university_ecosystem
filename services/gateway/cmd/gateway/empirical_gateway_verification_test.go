package main

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/alicebob/miniredis/v2"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/university-ecosystem/gateway/internal/config"
)

func empiricalTestSecrets() (string, string) {
	return strings.Repeat("jwt-", 16), strings.Repeat("hmac-", 16)
}

// TestEmpirical_Gateway_Ingress verifies gateway health responses and /ws route proxying.
func TestEmpirical_Gateway_Ingress(t *testing.T) {
	redisServer := miniredis.RunT(t)
	// Mock ws-hub backend server
	wsHubServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/ws":
			w.WriteHeader(http.StatusOK)
			//nolint:errcheck
			_, _ = w.Write([]byte("ws-upgraded"))
		default:
			http.NotFound(w, r)
		}
	}))
	defer wsHubServer.Close()

	t.Run("Health Endpoint Omits Alt-Svc Header", func(t *testing.T) {
		jwtSecret, hmacSecret := empiricalTestSecrets()
		cfg := &config.Config{
			Port:               "8080",
			BackendURL:         wsHubServer.URL,
			WsHubURL:           wsHubServer.URL,
			RedisURL:           "redis://" + redisServer.Addr() + "/3",
			RevocationRedisURL: "redis://" + redisServer.Addr() + "/0",
			JWTSecret:          jwtSecret,
			InternalHMACSecret: hmacSecret,
			AllowedOrigins:     []string{"*"},
			Environment:        "testing",
		}

		logger := initLogger()
		router, err := setupRouter(cfg, logger, nil, nil, t.Context())
		require.NoError(t, err)
		server := httptest.NewServer(router)
		defer server.Close()

		req, err := http.NewRequestWithContext(t.Context(), http.MethodGet, server.URL+"/health", nil)
		require.NoError(t, err)
		resp, err := http.DefaultClient.Do(req)
		require.NoError(t, err)
		//nolint:errcheck
		defer resp.Body.Close()

		assert.Equal(t, http.StatusOK, resp.StatusCode)
		assert.Empty(t, resp.Header.Get("Alt-Svc"))
	})

	t.Run("Proxy /ws to ws-hub", func(t *testing.T) {
		jwtSecret, hmacSecret := empiricalTestSecrets()
		cfg := &config.Config{
			Port:               "8080",
			BackendURL:         wsHubServer.URL,
			WsHubURL:           wsHubServer.URL,
			RedisURL:           "redis://" + redisServer.Addr() + "/3",
			RevocationRedisURL: "redis://" + redisServer.Addr() + "/0",
			JWTSecret:          jwtSecret,
			InternalHMACSecret: hmacSecret,
			AllowedOrigins:     []string{"*"},
			Environment:        "testing",
		}

		logger := initLogger()
		router, err := setupRouter(cfg, logger, nil, nil, t.Context())
		require.NoError(t, err)
		server := httptest.NewServer(router)
		defer server.Close()

		// /ws route proxy check
		reqWS, err := http.NewRequestWithContext(t.Context(), http.MethodGet, server.URL+"/ws?ticket=aabbcc", nil)
		require.NoError(t, err)
		resWS, err := http.DefaultClient.Do(reqWS)
		require.NoError(t, err)
		//nolint:errcheck
		defer resWS.Body.Close()
		assert.Equal(t, http.StatusOK, resWS.StatusCode)
	})
}
