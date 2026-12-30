package hub

import (
	"bytes"
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/stretchr/testify/require"
	"github.com/university-ecosystem/ws-hub/pkg/config"
)

func TestUpgradeAdmissionLogsOmitRequestMetadata(t *testing.T) {
	SetAllowedOrigins([]string{"https://allowed.example"})
	t.Cleanup(func() { SetAllowedOrigins(nil) })

	const clientIP = "192.0.2.23"
	const blockedOrigin = "https://private-client.example"
	cases := []struct {
		name    string
		status  int
		message string
	}{
		{"rate-limit", http.StatusTooManyRequests, "WebSocket upgrade rate limit exceeded"},
		{"origin", http.StatusForbidden, "WebSocket connection rejected: origin not allowed"},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var logs bytes.Buffer
			limiter := NewWSUpgradeRateLimiter(1, 60)
			t.Cleanup(limiter.Stop)
			h := &Hub{
				Logger:         slog.New(slog.NewJSONHandler(&logs, nil)),
				UpgradeLimiter: limiter,
			}
			if tc.status == http.StatusTooManyRequests {
				require.True(t, limiter.Allow(clientIP))
			}

			req := httptest.NewRequest(http.MethodGet, "/?ticket=fixture", nil)
			req.RemoteAddr = clientIP + ":6400"
			req.Header.Set("Origin", blockedOrigin)
			response := httptest.NewRecorder()
			h.HandleWebSocket(response, req, &config.Config{})

			require.Equal(t, tc.status, response.Code)
			var warning map[string]any
			require.NoError(t, json.Unmarshal(logs.Bytes(), &warning))
			require.Equal(t, "WARN", warning["level"])
			require.Equal(t, tc.message, warning["msg"])
			require.NotContains(t, logs.String(), clientIP)
			require.NotContains(t, logs.String(), blockedOrigin)
		})
	}

	t.Run("shutting-down", func(t *testing.T) {
		var logs bytes.Buffer
		h := &Hub{Logger: slog.New(slog.NewJSONHandler(&logs, nil))}
		h.MarkStopping()

		req := httptest.NewRequest(http.MethodGet, "/?ticket=fixture", nil)
		req.RemoteAddr = clientIP + ":6400"
		req.Header.Set("Origin", "https://allowed.example")
		response := httptest.NewRecorder()
		h.HandleWebSocket(response, req, &config.Config{})

		require.Equal(t, http.StatusServiceUnavailable, response.Code)
		var warning map[string]any
		require.NoError(t, json.Unmarshal(logs.Bytes(), &warning))
		require.Equal(t, "WARN", warning["level"])
		require.Equal(t, "WebSocket connection refused: hub is shutting down", warning["msg"])
		require.NotContains(t, logs.String(), "room revocation replay is still draining")
	})
}
