package main

import (
	"bufio"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/http/httptrace"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"github.com/university-ecosystem/gateway/middleware"
)

// The body deadline bounds how long a request body may take. It must not bound
// the answer: a slow backend, a long download, an event stream or a WebSocket
// upgrade all outlast it, through the real router and a listener shaped like the
// gateway's.
func TestRouterKeepsSlowAnswersAndTheConnectionAfterTheBodyDeadline(t *testing.T) {
	const allowance = 200 * time.Millisecond
	original := bodyReadPolicy
	bodyReadPolicy = middleware.BodyReadPolicy{Base: allowance, MinBytesPerSecond: 1, Max: allowance}
	t.Cleanup(func() { bodyReadPolicy = original })
	// The uploaded bytes add nothing: every answer below outlasts its deadline.
	require.Equal(t, allowance, bodyReadPolicy.Timeout(int64(len("file"))))

	// outlast returns once the answer is older than the allowance, or false when
	// the gateway gave the request up before that.
	outlast := func(r *http.Request) bool {
		select {
		case <-r.Context().Done():
			return false
		case <-time.After(3 * allowance):
			return true
		}
	}
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/v1/auth/events":
			_, _ = io.WriteString(w, "data: 1\n\n")
			_ = http.NewResponseController(w).Flush()
			if outlast(r) {
				_, _ = io.WriteString(w, "data: 2\n\n")
			}
		default:
			if _, err := io.Copy(io.Discard, r.Body); err != nil {
				return
			}
			if outlast(r) {
				_, _ = io.WriteString(w, "late")
			}
		}
	}))
	t.Cleanup(backend.Close)
	hub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !outlast(r) {
			return
		}
		conn, stream, err := http.NewResponseController(w).Hijack()
		if err != nil {
			t.Errorf("hijack: %v", err)
			return
		}
		defer func() { _ = conn.Close() }()
		_, _ = stream.WriteString("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n")
		_ = stream.Flush()
		if line, err := stream.ReadString('\n'); err == nil {
			_, _ = stream.WriteString("echo " + line)
			_ = stream.Flush()
		}
	}))
	t.Cleanup(hub.Close)

	router, cancel := newRouteBranchRouterWithUpstreams(t, backend.URL, hub.URL)
	t.Cleanup(cancel)
	gateway := httptest.NewUnstartedServer(router)
	gateway.Config = newAPIServer("", router)
	gateway.Start()
	t.Cleanup(gateway.Close)

	// One connection for every request, as the edge proxy pools them.
	transport := &http.Transport{MaxConnsPerHost: 1}
	t.Cleanup(transport.CloseIdleConnections)
	client := &http.Client{Transport: transport, Timeout: 20 * time.Second}
	exchange := func(method, path string, body io.Reader) (status int, answer string, reused bool) {
		ctx := httptrace.WithClientTrace(t.Context(), &httptrace.ClientTrace{
			GotConn: func(info httptrace.GotConnInfo) { reused = info.Reused },
		})
		request, err := http.NewRequestWithContext(ctx, method, gateway.URL+path, body)
		require.NoError(t, err)
		response, err := client.Do(request)
		require.NoError(t, err)
		defer func() { require.NoError(t, response.Body.Close()) }()
		content, err := io.ReadAll(response.Body)
		require.NoError(t, err)
		return response.StatusCode, string(content), reused
	}

	status, answer, _ := exchange(http.MethodGet, "/api/v1/auth/slow", nil)
	assert.Equal(t, http.StatusOK, status, "a slow backend answer")
	assert.Equal(t, "late", answer)

	status, answer, reused := exchange(http.MethodGet, "/api/v1/auth/slow", nil)
	assert.True(t, reused, "the next request must use the same connection")
	assert.Equal(t, http.StatusOK, status, "the next request on the same connection")
	assert.Equal(t, "late", answer)

	status, answer, _ = exchange(http.MethodGet, "/api/v1/auth/events", nil)
	assert.Equal(t, http.StatusOK, status)
	assert.Equal(t, "data: 1\n\ndata: 2\n\n", answer, "a stream that outlasts the allowance")

	status, answer, _ = exchange(http.MethodPost, "/api/v1/auth/upload", strings.NewReader("file"))
	assert.Equal(t, http.StatusOK, status, "a slow answer to an upload")
	assert.Equal(t, "late", answer)

	// A WebSocket upgrade that the hub answers after the allowance, and traffic
	// on the upgraded connection.
	connection, err := (&net.Dialer{Timeout: 5 * time.Second}).DialContext(t.Context(), "tcp", gateway.Listener.Addr().String())
	require.NoError(t, err)
	t.Cleanup(func() { _ = connection.Close() })
	require.NoError(t, connection.SetDeadline(time.Now().Add(20*time.Second)))
	_, err = io.WriteString(connection, "GET /ws/chat HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n")
	require.NoError(t, err)
	stream := bufio.NewReader(connection)
	upgraded, err := http.ReadResponse(stream, &http.Request{Method: http.MethodGet})
	require.NoError(t, err)
	require.NoError(t, upgraded.Body.Close())
	require.Equal(t, http.StatusSwitchingProtocols, upgraded.StatusCode, "a slow upgrade")

	_, err = io.WriteString(connection, "ping\n")
	require.NoError(t, err)
	line, err := stream.ReadString('\n')
	require.NoError(t, err)
	assert.Equal(t, "echo ping\n", line)
}
