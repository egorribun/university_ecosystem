package handlers

import (
	"bytes"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"google.golang.org/grpc"
)

func TestWave2_GO009_FileProcessSyncBodyLimitAndSanitizedError(t *testing.T) {
	gin.SetMode(gin.TestMode)
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))

	t.Run("oversized body returns 413 with static error", func(t *testing.T) {
		router := gin.New()
		router.POST("/sync", FileProcessSyncHandler(&grpc.ClientConn{}, nil, logger))

		big := `{"id":"550e8400-e29b-41d4-a716-446655440000","type":"resize","source_key":"a","dest_key":"b","options":{"pad":"` + strings.Repeat("x", 70*1024) + `"}}`
		req := httptest.NewRequest(http.MethodPost, "/sync", bytes.NewBufferString(big))
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)

		assert.Equal(t, http.StatusRequestEntityTooLarge, rec.Code)
		var payload map[string]string
		require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &payload))
		assert.Equal(t, "request body too large", payload["error"])
	})

	t.Run("validator error does not leak struct field names", func(t *testing.T) {
		router := gin.New()
		router.POST("/sync", FileProcessSyncHandler(&grpc.ClientConn{}, nil, logger))

		req := httptest.NewRequest(http.MethodPost, "/sync", bytes.NewBufferString(`{"id":"not-a-uuid"}`))
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)

		assert.Equal(t, http.StatusBadRequest, rec.Code)
		assert.NotContains(t, rec.Body.String(), "Field validation")
		assert.NotContains(t, rec.Body.String(), "fileProcessSyncRequest")
		var payload map[string]string
		require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &payload))
		assert.Equal(t, "invalid request payload", payload["error"])
	})

	t.Run("missing capability header rejected before decoding body", func(t *testing.T) {
		router := gin.New()
		router.POST("/sync", FileProcessSyncHandler(&grpc.ClientConn{}, nil, logger, []byte(gatewayCapabilityKey)))

		// Invalid/oversized body without capability header must return 403, not 400/413.
		req := httptest.NewRequest(http.MethodPost, "/sync", bytes.NewBufferString("{invalid-json"))
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)

		assert.Equal(t, http.StatusForbidden, rec.Code)
	})
}
