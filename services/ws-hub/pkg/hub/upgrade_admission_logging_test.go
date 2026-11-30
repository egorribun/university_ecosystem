package hub

import (
	"bytes"
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/quic-go/webtransport-go"
	"github.com/stretchr/testify/require"
	"github.com/university-ecosystem/ws-hub/pkg/config"
)

func TestUpgradeAdmissionLogsOmitRequestMetadata(t *testing.T) {
	t.Setenv("WS_ALLOWED_ORIGINS", "https://allowed.example")

	const clientIP = "192.0.2.23"
	const blockedOrigin = "https://private-client.example"
	transports := []struct {
		name   string
		handle func(*Hub, http.ResponseWriter, *http.Request, *config.Config)
	}{
		{"WebSocket", (*Hub).HandleWebSocket},
		{"WebTransport", (*Hub).HandleWebTransport},
	}
	cases := []struct {
		name   string
		status int
		reason string
	}{
		{"rate-limit", http.StatusTooManyRequests, " upgrade rate limit exceeded"},
		{"origin", http.StatusForbidden, " connection rejected: origin not allowed"},
	}

	for _, transport := range transports {
		for _, tc := range cases {
			t.Run(transport.name+"/"+tc.name, func(t *testing.T) {
				var logs bytes.Buffer
				limiter := NewWSUpgradeRateLimiter(1, 60)
				t.Cleanup(limiter.Stop)
				h := &Hub{
					Logger:             slog.New(slog.NewJSONHandler(&logs, nil)),
					UpgradeLimiter:     limiter,
					webTransportServer: &webtransport.Server{CheckOrigin: isUpgradeOriginAllowed},
				}
				if tc.status == http.StatusTooManyRequests {
					require.True(t, limiter.Allow(clientIP))
				}

				req := httptest.NewRequest(http.MethodGet, "/?ticket=fixture", nil)
				req.RemoteAddr = clientIP + ":6400"
				req.Header.Set("Origin", blockedOrigin)
				response := httptest.NewRecorder()
				transport.handle(h, response, req, &config.Config{})

				require.Equal(t, tc.status, response.Code)
				var warning map[string]any
				require.NoError(t, json.Unmarshal(logs.Bytes(), &warning))
				require.Equal(t, "WARN", warning["level"])
				require.Equal(t, transport.name+tc.reason, warning["msg"])
				require.NotContains(t, logs.String(), clientIP)
				require.NotContains(t, logs.String(), blockedOrigin)
			})
		}
	}
}
