package main

import (
	"io"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"github.com/university-ecosystem/gateway/middleware"
)

// A whole-request ReadTimeout would cut off slow chat-attachment uploads, so the
// public listener keeps it at zero and relies on the per-request body deadline.
func TestNewAPIServerBoundsHeadersButNotTheWholeRequest(t *testing.T) {
	srv := newAPIServer(":8080", nil)

	assert.Equal(t, ":8080", srv.Addr)
	assert.Equal(t, 5*time.Second, srv.ReadHeaderTimeout)
	assert.Zero(t, srv.ReadTimeout)
	assert.Zero(t, srv.WriteTimeout, "WebSocket upgrades need an unbounded write side")
	assert.Equal(t, 120*time.Second, srv.IdleTimeout)
	assert.Equal(t, 1<<13, srv.MaxHeaderBytes)
}

// The deadline is observable through the real router and a listener shaped like
// the gateway's: a body that stalls past the allowance is cut off, while the same
// body finishing inside it goes through.
func TestRouterAppliesTheBodyReadDeadlineToSlowUploads(t *testing.T) {
	original := bodyReadPolicy
	bodyReadPolicy = middleware.BodyReadPolicy{Base: 300 * time.Millisecond, MinBytesPerSecond: 1, Max: 10 * time.Second}
	t.Cleanup(func() { bodyReadPolicy = original })
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if _, err := io.Copy(io.Discard, r.Body); err != nil {
			http.Error(w, "body read failed", http.StatusBadRequest)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	}))
	t.Cleanup(backend.Close)
	router, cancel := newRouteBranchRouterWithUpstreams(t, backend.URL, "http://127.0.0.1:1")
	t.Cleanup(cancel)
	listener := httptest.NewUnstartedServer(router)
	listener.Config = newAPIServer("", router)
	listener.Start()
	t.Cleanup(listener.Close)

	post := func(first, second string, pause time.Duration, length int64) int {
		reader, writer := io.Pipe()
		go func() {
			_, _ = writer.Write([]byte(first))
			select {
			case <-time.After(pause):
				_, _ = writer.Write([]byte(second))
				_ = writer.CloseWithError(nil)
			case <-t.Context().Done():
				_ = writer.CloseWithError(t.Context().Err())
			}
		}()
		req, err := http.NewRequestWithContext(t.Context(), http.MethodPost, listener.URL+"/api/v1/csp-report", reader)
		require.NoError(t, err)
		req.ContentLength = length
		transport := &http.Transport{DisableKeepAlives: true}
		t.Cleanup(transport.CloseIdleConnections)
		resp, err := (&http.Client{Transport: transport, Timeout: 20 * time.Second}).Do(req)
		require.NoError(t, err)
		require.NoError(t, resp.Body.Close())
		return resp.StatusCode
	}

	// An undeclared length keeps the 300 ms base allowance: the stall is cut off
	// and the proxy reports the failed read.
	assert.Equal(t, http.StatusBadGateway, post("a", "b", 900*time.Millisecond, -1))
	// A declared length buys one more second per byte, so a slow upload finishes.
	assert.Equal(t, http.StatusNoContent, post("a", "b", 700*time.Millisecond, 2))
}
