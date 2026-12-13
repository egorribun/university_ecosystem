package middleware

import (
	"bytes"
	"context"
	"io"
	"log/slog"
	"math"
	"net"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestBodyReadPolicyTimeout(t *testing.T) {
	policy := DefaultBodyReadPolicy
	const kib = int64(1024)
	const mib = 1024 * kib

	tests := []struct {
		name          string
		contentLength int64
		want          time.Duration
	}{
		{name: "no body", contentLength: 0, want: 15 * time.Second},
		{name: "undeclared length", contentLength: -1, want: 15 * time.Second},
		{name: "small body adds one second", contentLength: kib, want: 16 * time.Second},
		{name: "one 15 MB attachment", contentLength: 15 * mib, want: 15*time.Second + 241*time.Second},
		{name: "30 MB request reaches the cap", contentLength: 30 * mib, want: 5 * time.Minute},
		{name: "hostile length", contentLength: math.MaxInt64, want: 5 * time.Minute},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			assert.Equal(t, tc.want, policy.Timeout(tc.contentLength))
		})
	}
}

func TestBodyReadPolicyTimeoutWithoutAMinimumRateUsesTheBase(t *testing.T) {
	policy := BodyReadPolicy{Base: 10 * time.Second, Max: time.Minute}
	assert.Equal(t, 10*time.Second, policy.Timeout(50*1024*1024))
}

func TestBodyReadPolicyTimeoutNeverExceedsTheCap(t *testing.T) {
	policy := BodyReadPolicy{Base: time.Minute, MinBytesPerSecond: 1024, Max: 30 * time.Second}
	assert.Equal(t, 30*time.Second, policy.Timeout(-1))
	assert.Equal(t, 30*time.Second, policy.Timeout(10))
}

// newBodyDeadlineServer runs a real net/http server shaped like the gateway's
// (header timeout set, no whole-request read timeout) behind the middleware.
func newBodyDeadlineServer(t *testing.T, policy BodyReadPolicy, logger *slog.Logger) string {
	t.Helper()
	gin.SetMode(gin.TestMode)
	router := gin.New()
	router.Use(BodyReadDeadline(policy, logger))
	router.POST("/upload", func(c *gin.Context) {
		received, err := io.Copy(io.Discard, c.Request.Body)
		if err != nil {
			c.Status(http.StatusRequestTimeout)
			return
		}
		c.JSON(http.StatusOK, gin.H{"received": received})
	})
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	require.NoError(t, err)
	srv := &http.Server{
		Handler:           router,
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       0,
	}
	go func() { _ = srv.Serve(listener) }()
	t.Cleanup(func() { _ = srv.Close() })
	return "http://" + listener.Addr().String() + "/upload"
}

// slowBody delivers its payload in two parts with a pause between them. The
// pause ends early when the test context is cancelled so no goroutine outlives
// the test.
func slowBody(ctx context.Context, first, second string, pause time.Duration) io.Reader {
	reader, writer := io.Pipe()
	go func() {
		_, _ = writer.Write([]byte(first))
		select {
		case <-time.After(pause):
			_, _ = writer.Write([]byte(second))
			_ = writer.Close()
		case <-ctx.Done():
			_ = writer.CloseWithError(ctx.Err())
		}
	}()
	return reader
}

// postDeclaredLength posts body with the given declared length and returns the
// response status, closing the response before it returns.
func postDeclaredLength(t *testing.T, url string, body io.Reader, length int64) int {
	t.Helper()
	req, err := http.NewRequestWithContext(t.Context(), http.MethodPost, url, body)
	require.NoError(t, err)
	req.ContentLength = length
	transport := &http.Transport{DisableKeepAlives: true}
	t.Cleanup(transport.CloseIdleConnections)
	resp, err := (&http.Client{Transport: transport, Timeout: 20 * time.Second}).Do(req)
	if err != nil {
		t.Fatal(err)
	}
	if resp == nil {
		t.Fatal("HTTP request returned a nil response")
		return 0
	}
	require.NoError(t, resp.Body.Close())
	return resp.StatusCode
}

func TestBodyReadDeadlineLetsAScaledUploadFinishPastTheBaseAllowance(t *testing.T) {
	// The base allowance (300 ms) expires during the pause, but the declared
	// length buys two more seconds, so the slow upload must complete.
	policy := BodyReadPolicy{Base: 300 * time.Millisecond, MinBytesPerSecond: 1, Max: 10 * time.Second}
	url := newBodyDeadlineServer(t, policy, slog.New(slog.DiscardHandler))

	status := postDeclaredLength(t, url, slowBody(t.Context(), "a", "b", 700*time.Millisecond), 2)

	assert.Equal(t, http.StatusOK, status)
}

func TestBodyReadDeadlineCutsOffAStalledBody(t *testing.T) {
	// An undeclared length keeps only the base allowance, so a client that
	// stalls past it is dropped instead of holding the connection.
	policy := BodyReadPolicy{Base: 300 * time.Millisecond, MinBytesPerSecond: 1, Max: 10 * time.Second}
	url := newBodyDeadlineServer(t, policy, slog.New(slog.DiscardHandler))

	// net/http lingers for 500 ms before it closes a connection whose request
	// body was not fully read; wait it out so the package leak check stays exact.
	t.Cleanup(func() { time.Sleep(600 * time.Millisecond) })
	status := postDeclaredLength(t, url, slowBody(t.Context(), "a", "b", 3*time.Second), -1)

	assert.Equal(t, http.StatusRequestTimeout, status)
}

type deadlineBlindWriter struct {
	http.ResponseWriter
}

func TestBodyReadDeadlineLogsAndContinuesWhenDeadlinesAreUnsupported(t *testing.T) {
	gin.SetMode(gin.TestMode)
	var logs bytes.Buffer
	logger := slog.New(slog.NewTextHandler(&logs, nil))
	recorder := httptest.NewRecorder()
	ctx, engine := gin.CreateTestContext(deadlineBlindWriter{ResponseWriter: recorder})
	engine.Use(BodyReadDeadline(DefaultBodyReadPolicy, logger))
	engine.GET("/", func(c *gin.Context) { c.Status(http.StatusNoContent) })
	ctx.Request = httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/", nil)

	engine.HandleContext(ctx)

	assert.Equal(t, http.StatusNoContent, ctx.Writer.Status())
	assert.Contains(t, logs.String(), "request body read deadline unavailable")
}
