package middleware

import (
	"bufio"
	"bytes"
	"context"
	"io"
	"log/slog"
	"math"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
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
	engine.POST("/", func(c *gin.Context) { c.Status(http.StatusNoContent) })
	ctx.Request = httptest.NewRequestWithContext(t.Context(), http.MethodPost, "/", strings.NewReader("a"))

	engine.HandleContext(ctx)

	assert.Equal(t, http.StatusNoContent, ctx.Writer.Status())
	assert.Contains(t, logs.String(), "request body read deadline unavailable")
}

// onePipeListener hands the server one end of a net.Pipe. A pipe keeps the
// deadlines of a connection like a socket does and, unlike a socket, runs on the
// fake clock of a synctest bubble.
type onePipeListener struct {
	conns  chan net.Conn
	closed chan struct{}
	once   sync.Once
}

func (l *onePipeListener) Accept() (net.Conn, error) {
	select {
	case conn := <-l.conns:
		return conn, nil
	case <-l.closed:
		return nil, net.ErrClosed
	}
}

func (l *onePipeListener) Close() error {
	l.once.Do(func() { close(l.closed) })
	return nil
}

func (l *onePipeListener) Addr() net.Addr { return &net.TCPAddr{} }

// keptConnection is one client connection to a server behind the middleware with
// the production policy. It must be used inside a synctest bubble.
type keptConnection struct {
	conn    net.Conn
	answers *bufio.Reader
}

func newKeptConnection(t *testing.T, register func(*gin.Engine), front ...gin.HandlerFunc) *keptConnection {
	t.Helper()
	router := gin.New()
	router.Use(front...)
	router.Use(BodyReadDeadline(DefaultBodyReadPolicy, slog.New(slog.DiscardHandler)))
	register(router)

	client, server := net.Pipe()
	listener := &onePipeListener{conns: make(chan net.Conn, 1), closed: make(chan struct{})}
	listener.conns <- server
	srv := &http.Server{Handler: router, ReadHeaderTimeout: 5 * time.Second}
	served := make(chan error, 1)
	go func() { served <- srv.Serve(listener) }()
	t.Cleanup(func() {
		assert.NoError(t, client.Close())
		assert.NoError(t, srv.Close())
		assert.ErrorIs(t, <-served, http.ErrServerClosed)
		// net/http lingers before it closes a connection whose body it did not
		// read; the fake clock passes that at once.
		<-time.After(time.Second)
	})
	return &keptConnection{conn: client, answers: bufio.NewReader(client)}
}

// send writes raw request bytes and returns the status and body of the answer.
func (k *keptConnection) send(t *testing.T, method, request string) (int, string) {
	t.Helper()
	_, err := io.WriteString(k.conn, request)
	require.NoError(t, err)
	response, err := http.ReadResponse(k.answers, &http.Request{Method: method})
	require.NoError(t, err)
	body, err := io.ReadAll(response.Body)
	require.NoError(t, err)
	require.NoError(t, response.Body.Close())
	return response.StatusCode, string(body)
}

// A request without a body has nothing to wait for. A read deadline on it ends
// the background read of net/http instead, which cancels the context of the
// connection: the answer is cut, and so is every later one on that connection.
func TestBodyReadDeadlineLeavesARequestWithoutABodyAndItsConnectionAlone(t *testing.T) {
	gin.SetMode(gin.TestMode)
	// Each answer takes far longer than any body deadline of a small request.
	const answerTime = 4 * time.Minute

	tests := []struct {
		name     string
		method   string
		request  string
		wantBody string
		front    []gin.HandlerFunc
	}{
		{name: "read", method: http.MethodGet, request: "GET /slow HTTP/1.1\r\nHost: gateway\r\n\r\n", wantBody: "firstlast"},
		{name: "head", method: http.MethodHead, request: "HEAD /slow HTTP/1.1\r\nHost: gateway\r\n\r\n"},
		{name: "delete", method: http.MethodDelete, request: "DELETE /slow HTTP/1.1\r\nHost: gateway\r\n\r\n", wantBody: "firstlast"},
		{name: "preflight", method: http.MethodOptions, request: "OPTIONS /slow HTTP/1.1\r\nHost: gateway\r\n\r\n", wantBody: "firstlast"},
		{name: "declared empty body", method: http.MethodPost, request: "POST /slow HTTP/1.1\r\nHost: gateway\r\nContent-Length: 0\r\n\r\n", wantBody: "firstlast"},
		// A middleware in front may wrap the body, as the Sentry one does.
		{name: "wrapped empty body", method: http.MethodGet, request: "GET /slow HTTP/1.1\r\nHost: gateway\r\n\r\n", wantBody: "firstlast", front: []gin.HandlerFunc{func(c *gin.Context) {
			c.Request.Body = io.NopCloser(c.Request.Body)
		}}},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				connection := newKeptConnection(t, func(router *gin.Engine) {
					// A download or event stream: the first part, a long pause, the
					// rest. A proxy stops copying when the request context ends.
					router.Any("/slow", func(c *gin.Context) {
						_, _ = c.Writer.WriteString("first")
						c.Writer.Flush()
						select {
						case <-c.Request.Context().Done():
						case <-time.After(answerTime):
							_, _ = c.Writer.WriteString("last")
						}
					})
				}, tc.front...)

				for _, attempt := range []string{"first request", "next request on the same connection"} {
					status, body := connection.send(t, tc.method, tc.request)
					assert.Equal(t, http.StatusOK, status, attempt)
					assert.Equal(t, tc.wantBody, body, attempt)
				}
			})
		})
	}
}

// Skipping requests without a body must not loosen anything for a body: a client
// that stops sending is still dropped exactly at the deadline of the policy.
func TestBodyReadDeadlineStillCutsAStalledBodyAtTheDeadlineOfThePolicy(t *testing.T) {
	gin.SetMode(gin.TestMode)
	tests := []struct {
		name    string
		request string
		want    time.Duration
	}{
		{name: "declared length", request: "POST /upload HTTP/1.1\r\nHost: gateway\r\nContent-Length: 100\r\n\r\nx", want: 16 * time.Second},
		{name: "undeclared length", request: "POST /upload HTTP/1.1\r\nHost: gateway\r\nTransfer-Encoding: chunked\r\n\r\n1\r\nx\r\n", want: 15 * time.Second},
		{name: "a body on a read", request: "GET /upload HTTP/1.1\r\nHost: gateway\r\nContent-Length: 100\r\n\r\nx", want: 16 * time.Second},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				var waited time.Duration
				connection := newKeptConnection(t, func(router *gin.Engine) {
					router.Any("/upload", func(c *gin.Context) {
						started := time.Now()
						_, err := io.Copy(io.Discard, c.Request.Body)
						waited = time.Since(started)
						var networkError net.Error
						if assert.ErrorAs(t, err, &networkError) && networkError.Timeout() {
							c.Status(http.StatusRequestTimeout)
						}
					})
				})

				status, _ := connection.send(t, http.MethodPost, tc.request)

				assert.Equal(t, http.StatusRequestTimeout, status)
				assert.Equal(t, tc.want, waited)
			})
		})
	}
}
