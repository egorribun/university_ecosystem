package main

import (
	"bufio"
	"context"
	"errors"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"sync"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"github.com/university-ecosystem/gateway/internal/config"
)

func TestSetupRouter_RejectsDotSegmentsAndEncodedTraversalOnAPIAndWS(t *testing.T) {
	var forwardedMu sync.Mutex
	var forwarded []string
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		forwardedMu.Lock()
		forwarded = append(forwarded, r.Method+" "+r.URL.Path)
		forwardedMu.Unlock()
		w.WriteHeader(http.StatusOK)
	}))
	t.Cleanup(backend.Close)

	router, cancel := newRouteBranchRouterWithUpstreams(t, backend.URL, backend.URL)
	t.Cleanup(cancel)

	cases := []struct {
		name    string
		path    string
		rawPath string
	}{
		{name: "dotdot after auth prefix", path: "/api/v1/auth/../users/me"},
		{name: "encoded dotdot after auth prefix", path: "/api/v1/auth/%2e%2e/users/me"},
		{name: "encoded slash traversal", path: "/api/v1/auth/..%2fusers/me", rawPath: "/api/v1/auth/..%2fusers/me"},
		{name: "encoded dot in raw path", path: "/api/v1/auth/me", rawPath: "/api/v1/auth/%2e%2e/users/me"},
		{name: "dotdot after img prefix", path: "/api/v1/img/../users/me"},
		{name: "single dot segment", path: "/api/v1/auth/./login"},
		{name: "backslash traversal", path: `/api/v1/auth/..\users/me`},
		{name: "double slash", path: "/api/v1/auth//login"},
		{name: "ws traversal", path: "/ws/../api/v1/users/me"},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			rec := httptest.NewRecorder()
			req := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/placeholder", nil)
			req.URL.Path = tc.path
			req.URL.RawPath = tc.rawPath
			router.ServeHTTP(rec, req)
			assert.Equal(t, http.StatusNotFound, rec.Code)
			assert.JSONEq(t, `{"error":"endpoint not found"}`, rec.Body.String())
		})
	}

	forwardedMu.Lock()
	defer forwardedMu.Unlock()
	assert.Empty(t, forwarded, "traversal paths must never reach backend or ws-hub")
}

func TestSetupRouter_PublicReadRoutesAllowAnonymousAndProtectSiblings(t *testing.T) {
	var forwardedMu sync.Mutex
	var forwarded []string
	forwardedSnapshot := func() []string {
		forwardedMu.Lock()
		defer forwardedMu.Unlock()
		return append([]string(nil), forwarded...)
	}
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		forwardedMu.Lock()
		forwarded = append(forwarded, r.Method+" "+r.URL.Path)
		forwardedMu.Unlock()
		w.WriteHeader(http.StatusOK)
		_, _ = io.WriteString(w, `{"ok":true}`)
	}))
	t.Cleanup(backend.Close)

	router, cancel := newRouteBranchRouterWithUpstreams(t, backend.URL, "http://127.0.0.1:1")
	t.Cleanup(cancel)

	publicReads := []struct {
		method string
		path   string
	}{
		{http.MethodGet, "/api/v1/news"},
		{http.MethodHead, "/api/v1/news"},
		{http.MethodGet, "/api/v1/news/11111111-1111-4111-8111-111111111111"},
		{http.MethodHead, "/api/v1/news/11111111-1111-4111-8111-111111111111"},
		{http.MethodGet, "/api/v1/news/11111111-1111-4111-8111-111111111111/interactions"},
		{http.MethodHead, "/api/v1/news/11111111-1111-4111-8111-111111111111/interactions"},
		{http.MethodGet, "/api/v1/schedule/11111111-1111-4111-8111-111111111111"},
		{http.MethodHead, "/api/v1/schedule/11111111-1111-4111-8111-111111111111"},
		{http.MethodGet, "/api/v1/groups"},
		{http.MethodHead, "/api/v1/groups"},
		{http.MethodGet, "/api/v1/stories"},
		{http.MethodHead, "/api/v1/stories"},
		{http.MethodGet, "/api/v1/push/vapid-public-key"},
		{http.MethodHead, "/api/v1/push/vapid-public-key"},
	}

	var expectedForwarded []string
	for _, tc := range publicReads {
		rec := httptest.NewRecorder()
		req := httptest.NewRequestWithContext(t.Context(), tc.method, tc.path, nil)
		router.ServeHTTP(rec, req)
		assert.Equal(t, http.StatusOK, rec.Code, tc.method+" "+tc.path)
		expectedForwarded = append(expectedForwarded, tc.method+" "+tc.path)
	}
	require.Equal(t, expectedForwarded, forwardedSnapshot())

	protectedRoutes := []struct {
		method string
		path   string
	}{
		{http.MethodGet, "/api/v1/events"},
		{http.MethodGet, "/api/v1/news/search/extra"},
		{http.MethodPost, "/api/v1/news"},
		{http.MethodPatch, "/api/v1/news/11111111-1111-4111-8111-111111111111"},
		{http.MethodDelete, "/api/v1/news/11111111-1111-4111-8111-111111111111"},
		{http.MethodPost, "/api/v1/schedule"},
		{http.MethodGet, "/api/v1/schedule/mine"},
		{http.MethodHead, "/api/v1/schedule/mine"},
		{http.MethodGet, "/api/v1/schedule/teacher-accounts"},
		{http.MethodGet, "/api/v1/schedule/unlinked-teachers"},
		{http.MethodGet, "/api/v1/schedule/11111111-1111-4111-8111-111111111111/extra"},
		{http.MethodGet, "/api/v1/groups/extra"},
		{http.MethodPost, "/api/v1/stories"},
		{http.MethodGet, "/api/v1/stories/extra"},
		{http.MethodGet, "/api/v1/push/topics"},
		{http.MethodPost, "/api/v1/push/subscribe"},
	}

	for _, tc := range protectedRoutes {
		rec := httptest.NewRecorder()
		req := httptest.NewRequestWithContext(t.Context(), tc.method, tc.path, nil)
		router.ServeHTTP(rec, req)
		assert.Equal(t, http.StatusUnauthorized, rec.Code, tc.method+" "+tc.path)
	}
	assert.Equal(t, expectedForwarded, forwardedSnapshot(), "protected routes must never reach backend")
}

func TestSetupRouter_BlocksHealthMetricsReadinessFloodsInNoRoute(t *testing.T) {
	var forwardedMu sync.Mutex
	var forwarded []string
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		forwardedMu.Lock()
		forwarded = append(forwarded, r.Method+" "+r.URL.Path)
		forwardedMu.Unlock()
		w.WriteHeader(http.StatusOK)
	}))
	t.Cleanup(backend.Close)

	router, cancel := newRouteBranchRouterWithUpstreams(t, backend.URL, "http://127.0.0.1:1")
	t.Cleanup(cancel)

	blocked := []struct {
		method string
		path   string
	}{
		{http.MethodPost, "/health"},
		{http.MethodPost, "/health/ready"},
		{http.MethodGet, "/health/custom"},
		{http.MethodGet, "/readiness"},
		{http.MethodPost, "/readiness"},
		{http.MethodGet, "/metrics"},
		{http.MethodPost, "/metrics"},
	}
	for _, tc := range blocked {
		rec := httptest.NewRecorder()
		req := httptest.NewRequestWithContext(t.Context(), tc.method, tc.path, nil)
		router.ServeHTTP(rec, req)
		assert.Equal(t, http.StatusNotFound, rec.Code, tc.method+" "+tc.path)
		assert.JSONEq(t, `{"error":"endpoint not found"}`, rec.Body.String(), tc.method+" "+tc.path)
	}

	forwardedMu.Lock()
	defer forwardedMu.Unlock()
	assert.Empty(t, forwarded, "blocked health/metrics/readiness routes must never reach backend")
}

func TestRunServer_ManagedMetricsServerErrorsAreLoggedAndJoined(t *testing.T) {
	hooksMu.Lock()
	oldAddr := metricsListenAddr
	oldListen := listenAndServeMetricsFunc
	oldShutdown := shutdownMetricsServerFunc
	t.Cleanup(func() {
		hooksMu.Lock()
		metricsListenAddr = oldAddr
		listenAndServeMetricsFunc = oldListen
		shutdownMetricsServerFunc = oldShutdown
		hooksMu.Unlock()
	})
	metricsListenAddr = "127.0.0.1:0"
	listenCalled := make(chan struct{})
	listenErr := errors.New("synthetic metrics listen error")
	listenAndServeMetricsFunc = func(srv *http.Server) error {
		assert.Equal(t, 5*time.Second, srv.ReadHeaderTimeout)
		assert.Equal(t, 10*time.Second, srv.ReadTimeout)
		assert.Equal(t, 10*time.Second, srv.WriteTimeout)
		assert.Equal(t, 60*time.Second, srv.IdleTimeout)
		assert.Equal(t, 1<<13, srv.MaxHeaderBytes)
		close(listenCalled)
		return listenErr
	}
	shutdownCalled := false
	shutdownMetricsServerFunc = func(srv *http.Server, ctx context.Context) error {
		shutdownCalled = true
		return errors.Join(oldShutdown(srv, ctx), errors.New("synthetic metrics shutdown error"))
	}
	hooksMu.Unlock()

	quit := make(chan os.Signal, 1)
	done := make(chan error, 1)
	go func() {
		done <- runServer(&config.Config{Port: "0"}, gin.New(), slog.New(slog.NewTextHandler(io.Discard, nil)), quit)
	}()

	select {
	case <-listenCalled:
	case <-time.After(2 * time.Second):
		t.Fatal("metrics server was not started")
	}

	select {
	case err := <-done:
		require.ErrorIs(t, err, listenErr)
	case <-time.After(2 * time.Second):
		t.Fatal("runServer did not exit")
	}
	require.True(t, shutdownCalled)
}

// The proxy passes a bodyless 404 on as it is. If gin adds its own page to it,
// that is a write past "Content-Length: 0", and net/http closes the connection
// without saying so: the next request on it fails.
func TestRouterPassesABodylessNotFoundOnAndKeepsTheConnection(t *testing.T) {
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusNotFound)
	}))
	t.Cleanup(backend.Close)
	router, cancel := newRouteBranchRouterWithUpstreams(t, backend.URL, backend.URL)
	t.Cleanup(cancel)
	gateway := httptest.NewServer(router)
	t.Cleanup(gateway.Close)

	// One raw connection: a client would retry a dropped one and hide it.
	connection, err := (&net.Dialer{Timeout: 5 * time.Second}).DialContext(t.Context(), "tcp", gateway.Listener.Addr().String())
	require.NoError(t, err)
	t.Cleanup(func() { _ = connection.Close() })
	require.NoError(t, connection.SetDeadline(time.Now().Add(20*time.Second)))
	answers := bufio.NewReader(connection)

	for _, attempt := range []string{"first request", "next request on the same connection"} {
		_, err = io.WriteString(connection, "GET /gone HTTP/1.1\r\nHost: localhost\r\n\r\n")
		require.NoError(t, err, attempt)
		response, err := http.ReadResponse(answers, &http.Request{Method: http.MethodGet})
		require.NoError(t, err, attempt)
		body, err := io.ReadAll(response.Body)
		require.NoError(t, err, attempt)
		require.NoError(t, response.Body.Close())
		assert.Equal(t, http.StatusNotFound, response.StatusCode, attempt)
		assert.Empty(t, string(body), attempt)
	}
}
