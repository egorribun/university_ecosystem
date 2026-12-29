package handlers

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	pb "github.com/university-ecosystem/core/gen/go/file_processor/v1"
	"google.golang.org/grpc"
)

func TestProxyWithoutFileHandlerSignsProxiedNonSyncRequests(t *testing.T) {
	const (
		userID    = "user-verified-without-file"
		sessionID = "session-verified-without-file"
		tenantID  = "tenant-verified-without-file"
	)
	secret := []byte("synthetic-handlers-hmac-key")
	var captured http.Header
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		captured = r.Header.Clone()
		w.WriteHeader(http.StatusNoContent)
	}))
	t.Cleanup(backend.Close)

	router := gin.New()
	router.Any("/v1/*path", func(c *gin.Context) {
		c.Set("user_id", userID)
		c.Set("session_id", sessionID)
		c.Set("tenant_id", tenantID)
		c.Next()
	}, ProxyWithoutFileHandler(createTestProxy(backend.URL), secret))

	req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/v1/files/other", nil)
	req.Header.Set("X-User-ID", "forged-user")
	req.Header.Set("X-Session-ID", "forged-session")
	req.Header.Set("X-Tenant-ID", "forged-tenant")
	req.Header.Set("X-Internal-Signature", "forged-signature")
	rec := newCloseNotifyingRecorder()

	router.ServeHTTP(rec, req)

	assert.Equal(t, http.StatusNoContent, rec.Code)
	assert.Equal(t, userID, captured.Get("X-User-ID"))
	assert.Equal(t, sessionID, captured.Get("X-Session-ID"))
	assert.Equal(t, tenantID, captured.Get("X-Tenant-ID"))
	mac := hmac.New(sha256.New, secret)
	_, err := mac.Write([]byte(userID + ":" + sessionID + ":" + tenantID))
	require.NoError(t, err)
	assert.Equal(t, hex.EncodeToString(mac.Sum(nil)), captured.Get("X-Internal-Signature"))
}

func TestFileProcessSyncRouteMatchIsExact(t *testing.T) {
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	const validPayload = `{"id":"550e8400-e29b-41d4-a716-446655440000","type":"image_resize","source_key":"in.png","dest_key":"out.png"}`

	for _, suffix := range []string{"/v1/files/process/sync/extra", "/v1/files/process/sync2"} {
		t.Run("without file processor "+suffix, func(t *testing.T) {
			var proxyHits int
			backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				proxyHits++
				w.WriteHeader(http.StatusNoContent)
			}))
			t.Cleanup(backend.Close)

			router := gin.New()
			router.Any("/v1/*path", ProxyWithoutFileHandler(createTestProxy(backend.URL), nil))
			req := httptest.NewRequestWithContext(context.Background(), http.MethodPost, suffix, bytes.NewBufferString(validPayload))
			req.Header.Set("Content-Type", "application/json")
			rec := newCloseNotifyingRecorder()

			router.ServeHTTP(rec, req)

			assert.Equal(t, http.StatusNoContent, rec.Code)
			assert.Equal(t, 1, proxyHits)
		})

		t.Run("with file processor "+suffix, func(t *testing.T) {
			var proxyHits int
			var grpcCalled bool
			backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				proxyHits++
				w.WriteHeader(http.StatusNoContent)
			}))
			t.Cleanup(backend.Close)

			grpcMock := &spyFileProcessingClient{
				mock:   &mockFileProcessingServiceClient{resp: &pb.ProcessFileResponse{JobId: "job", DestKey: "out.png"}},
				called: &grpcCalled,
			}
			router := gin.New()
			router.Any("/v1/*path", ProxyOrFileHandler(createTestProxy(backend.URL), nil, &grpc.ClientConn{}, grpcMock, logger))
			req := httptest.NewRequestWithContext(context.Background(), http.MethodPost, suffix, bytes.NewBufferString(validPayload))
			req.Header.Set("Content-Type", "application/json")
			rec := newCloseNotifyingRecorder()

			router.ServeHTTP(rec, req)

			assert.Equal(t, http.StatusNoContent, rec.Code)
			assert.Equal(t, 1, proxyHits)
			assert.False(t, grpcCalled)
		})
	}
}
