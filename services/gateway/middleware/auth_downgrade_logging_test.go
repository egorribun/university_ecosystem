package middleware

import (
	"bytes"
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/stretchr/testify/require"
)

func TestJWTAlgorithmWarningsOmitRequestMetadata(t *testing.T) {
	_, publicKey := rsaTestKeys(t)
	m := NewJWTMiddlewareWithConfig(testSecret, publicKey, nil, DefaultL1CacheConfig())
	token := createValidToken(testSecret, freshClaims("fixture-session"))
	const peerIP = "192.0.2.25"

	for _, tc := range []struct {
		name       string
		middleware gin.HandlerFunc
		status     int
		message    string
	}{
		{"required", m.Validate(t.Context()), http.StatusUnauthorized, "algorithm downgrade attempt rejected"},
		{"optional", m.Optional(t.Context()), http.StatusOK, "algorithm downgrade attempt rejected (optional)"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var logs bytes.Buffer
			previous := slog.Default()
			slog.SetDefault(slog.New(slog.NewJSONHandler(&logs, nil)))
			t.Cleanup(func() { slog.SetDefault(previous) })

			probe, captured := captureContextHandler()
			router := gin.New()
			router.GET("/test", tc.middleware, probe)
			request := bearerRequest(t, token)
			request.RemoteAddr = peerIP + ":8100"
			response := httptest.NewRecorder()
			router.ServeHTTP(response, request)

			require.Equal(t, tc.status, response.Code)
			require.NotContains(t, *captured, "user_id")
			var warning map[string]any
			require.NoError(t, json.Unmarshal(logs.Bytes(), &warning))
			require.Equal(t, "WARN", warning["level"])
			require.Equal(t, "jwt_alg_downgrade", warning["event"])
			require.Equal(t, tc.message, warning["msg"])
			require.NotContains(t, logs.String(), peerIP)
			require.NotContains(t, logs.String(), "HS256")
		})
	}
}
