package main

import (
	"encoding/json"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"sync/atomic"
	"testing"

	"github.com/alicebob/miniredis/v2"
	"github.com/gin-gonic/gin"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"github.com/university-ecosystem/gateway/internal/config"
)

// clientIPChain is shared with tests/test_kind_client_ip_chain.py, which hands
// every expected backend_xff to the backend's own client address resolution.
type clientIPChain struct {
	GatewayTrustedProxies []string `json:"gateway_trusted_proxies"`
	Cases                 []struct {
		Name       string `json:"name"`
		Via        string `json:"via"`
		Peer       string `json:"peer"`
		SentXFF    string `json:"sent_xff"`
		BackendXFF string `json:"backend_xff"`
	} `json:"cases"`
}

func TestGatewayForwardsTheClientAddressChain(t *testing.T) {
	raw, err := os.ReadFile("testdata/client_ip_chain.json")
	require.NoError(t, err)
	var chain clientIPChain
	require.NoError(t, json.Unmarshal(raw, &chain))

	var forwarded atomic.Value
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		forwarded.Store(r.Header.Get("X-Forwarded-For"))
		w.WriteHeader(http.StatusNoContent)
	}))
	t.Cleanup(backend.Close)

	gin.SetMode(gin.TestMode)
	redisURL := "redis://" + miniredis.RunT(t).Addr()
	router, err := setupRouter(&config.Config{
		BackendURL:         backend.URL,
		WsHubURL:           "http://127.0.0.1:1",
		RedisURL:           redisURL + "/3",
		RevocationRedisURL: redisURL + "/0",
		JWTSecret:          routeBranchJWTSecret,
		AllowedOrigins:     []string{"http://localhost"},
		TrustedProxies:     chain.GatewayTrustedProxies,
		RateLimitRPS:       100,
		RateLimitBurst:     200,
	}, slog.New(slog.NewTextHandler(io.Discard, nil)), nil, nil, t.Context())
	require.NoError(t, err)

	checked := 0
	for _, tc := range chain.Cases {
		if tc.Via != "gateway" {
			continue
		}
		checked++
		t.Run(tc.Name, func(t *testing.T) {
			forwarded.Store("")
			request := httptest.NewRequestWithContext(t.Context(), http.MethodPost, "/api/v1/password/forgot", nil)
			request.RemoteAddr = net.JoinHostPort(tc.Peer, "45678")
			if tc.SentXFF != "" {
				request.Header.Set("X-Forwarded-For", tc.SentXFF)
			}
			recorder := httptest.NewRecorder()
			router.ServeHTTP(recorder, request)

			require.Equal(t, http.StatusNoContent, recorder.Code)
			assert.Equal(t, tc.BackendXFF, forwarded.Load())
		})
	}
	require.Positive(t, checked)
}
