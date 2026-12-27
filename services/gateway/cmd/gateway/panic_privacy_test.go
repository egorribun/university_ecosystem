package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"fmt"
	"io"
	"log"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"
	"github.com/getsentry/sentry-go"
	"github.com/gin-gonic/gin"
	"github.com/quic-go/quic-go/http3"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/exporters/otlp/otlptrace/otlptracegrpc"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
	"go.opentelemetry.io/otel/sdk/trace/tracetest"

	pb "github.com/university-ecosystem/core/gen/go/file_processor/v1"
	"github.com/university-ecosystem/gateway/internal/config"
	"github.com/university-ecosystem/gateway/middleware"
)

// What a request carries and no output of the gateway may repeat.
const (
	privateUser       = "3f8b2c1a-9d47-4e06-a5b3-7c1e0f2d8a64"
	privateSession    = "panic-privacy-session"
	privateSearch     = "zzsearchwords"
	privateCookie     = "zz-second-cookie"
	privateCSRF       = "zz-csrf-header"
	privateCapability = "zz-capability-header"
	privateBody       = "zz-request-body"
)

type lockedBuffer struct {
	mu     sync.Mutex
	buffer bytes.Buffer
}

func (b *lockedBuffer) Write(data []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buffer.Write(data)
}

func (b *lockedBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buffer.String()
}

// captureProcessLogs collects everything the process writes through gin, the log
// package and slog. The logger redacts nothing, so a value it is handed shows.
func captureProcessLogs(t *testing.T) (*lockedBuffer, *slog.Logger) {
	t.Helper()
	output := &lockedBuffer{}
	logger := slog.New(slog.NewJSONHandler(output, nil))

	previousLogger, previousOutput, previousFlags := slog.Default(), log.Writer(), log.Flags()
	previousGinOutput, previousGinErrors := gin.DefaultWriter, gin.DefaultErrorWriter
	slog.SetDefault(logger)
	log.SetOutput(output)
	gin.DefaultWriter, gin.DefaultErrorWriter = output, output
	t.Cleanup(func() {
		slog.SetDefault(previousLogger)
		log.SetOutput(previousOutput)
		log.SetFlags(previousFlags)
		gin.DefaultWriter, gin.DefaultErrorWriter = previousGinOutput, previousGinErrors
	})
	return output, logger
}

func setupPanicTestRouter(t *testing.T, cfg *config.Config, logger *slog.Logger) *gin.Engine {
	t.Helper()
	ctx, cancel := context.WithCancel(t.Context())
	lifecycle := &routerLifecycle{}
	router, err := setupRouter(cfg, logger, nil, nil, ctx, lifecycle)
	require.NoError(t, err)
	t.Cleanup(func() {
		cancel()
		assert.NoError(t, lifecycle.Close())
	})
	return router
}

func panicTestConfig(t *testing.T, backendURL string) *config.Config {
	t.Helper()
	redisURL := "redis://" + miniredis.RunT(t).Addr()
	return &config.Config{
		BackendURL:         backendURL,
		WsHubURL:           "http://127.0.0.1:1",
		RedisURL:           redisURL + "/3",
		RevocationRedisURL: redisURL + "/0",
		JWTSecret:          routeBranchJWTSecret,
		InternalHMACSecret: routeBranchJWTSecret,
		AllowedOrigins:     []string{"http://localhost"},
		RateLimitRPS:       100,
		RateLimitBurst:     200,
	}
}

// signedInRequest carries every private value at once.
func signedInRequest(t *testing.T, method, target string) (*http.Request, string) {
	t.Helper()
	token := signRouteBranchToken(t, privateUser, privateSession, true)
	request, err := http.NewRequestWithContext(t.Context(), method, target, strings.NewReader(privateBody))
	require.NoError(t, err)
	request.AddCookie(&http.Cookie{Name: middleware.AccessTokenCookieName, Value: token})
	request.AddCookie(&http.Cookie{Name: "trusted_device", Value: privateCookie})
	request.Header.Set("X-CSRF-Token", privateCSRF)
	request.Header.Set(pb.ProcessingCapabilityHeader, privateCapability)
	request.Header.Set("Referer", "http://testserver/news?q="+privateSearch)
	return request, token
}

// requireNothingPrivate fails when a value of the request, or one the gateway
// adds to it, appears in the output.
func requireNothingPrivate(t *testing.T, output, token string, forwarded http.Header) {
	t.Helper()
	signature := forwarded.Get("X-Internal-Signature")
	require.Len(t, signature, 64, "the gateway signed the request")
	require.Equal(t, privateUser, forwarded.Get("X-User-ID"))
	for _, private := range []string{
		token, signature, privateUser, privateSession, privateSearch,
		privateCookie, privateCSRF, privateCapability, privateBody,
	} {
		assert.NotContains(t, output, private)
	}
}

// reportPanics records what the router passes up to the server.
func reportPanics(router http.Handler, raised chan<- any) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		defer func() {
			value := recover()
			raised <- value
			if value != nil {
				panic(value)
			}
		}()
		router.ServeHTTP(w, r)
	})
}

func receive[T any](t *testing.T, values <-chan T) T {
	t.Helper()
	select {
	case value := <-values:
		return value
	case <-time.After(30 * time.Second):
		t.Fatal("nothing arrived")
		var none T
		return none
	}
}

// answerBackend answers with a short complete body and reports the headers the
// gateway sent it.
func answerBackend(t *testing.T, forwarded chan<- http.Header) *httptest.Server {
	t.Helper()
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		forwarded <- r.Header.Clone()
		_, err := io.WriteString(w, "complete answer")
		assert.NoError(t, err)
	}))
	t.Cleanup(backend.Close)
	return backend
}

func TestClientDisconnectAbortsAndLogsNothingPrivate(t *testing.T) {
	output, logger := captureProcessLogs(t)
	forwarded := make(chan http.Header, 1)
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		forwarded <- r.Header.Clone()
		chunk := bytes.Repeat([]byte("x"), 32<<10)
		for r.Context().Err() == nil {
			if _, err := w.Write(chunk); err != nil {
				return
			}
		}
	}))
	t.Cleanup(backend.Close)
	router := setupPanicTestRouter(t, panicTestConfig(t, backend.URL), logger)
	raised := make(chan any, 1)
	server := httptest.NewServer(reportPanics(router, raised))
	t.Cleanup(server.Close)

	request, token := signedInRequest(t, http.MethodPost, server.URL+"/api/v1/users/me?q="+privateSearch)
	connection, err := (&net.Dialer{}).DialContext(t.Context(), "tcp", server.Listener.Addr().String())
	require.NoError(t, err)
	require.NoError(t, request.Write(connection))
	status, err := bufio.NewReader(connection).ReadString('\n')
	require.NoError(t, err)
	require.Contains(t, status, "200")
	require.NoError(t, connection.Close())

	assert.Equal(t, http.ErrAbortHandler, receive(t, raised), "the server has to learn of the broken response")
	server.Close()
	requireNothingPrivate(t, output.String(), token, receive(t, forwarded))
	assert.NotContains(t, output.String(), "Panic recovered", "a client that goes away is no fault of the gateway")
}

// brokenWriter fails with a panic whose words hold the whole request head, once
// the gateway has signed it and begun to answer.
type brokenWriter struct {
	http.ResponseWriter
	request *http.Request
}

func (w brokenWriter) Write([]byte) (int, error) {
	panic(fmt.Errorf("write %s %v", w.request.URL, w.request.Header))
}

func breakWrites(router http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Has("break") {
			w = brokenWriter{ResponseWriter: w, request: r}
		}
		router.ServeHTTP(w, r)
	})
}

// requireBrokenResponse checks that the client cannot take the answer for a
// complete one.
func requireBrokenResponse(t *testing.T, request *http.Request) {
	t.Helper()
	client := &http.Client{Transport: &http.Transport{DisableKeepAlives: true}}
	response, err := client.Do(request)
	if err == nil && response != nil {
		_, err = io.ReadAll(response.Body)
		require.NoError(t, response.Body.Close())
	}
	require.Error(t, err)
}

func requireAnswer(t *testing.T, request *http.Request, status int, body string) {
	t.Helper()
	response, err := http.DefaultClient.Do(request)
	require.NoError(t, err)
	if response == nil {
		t.Fatal("expected a response from the test server")
		return
	}
	defer func() {
		assert.NoError(t, response.Body.Close())
	}()
	answer, err := io.ReadAll(response.Body)
	require.NoError(t, err)
	assert.Equal(t, status, response.StatusCode)
	assert.Equal(t, body, string(answer))
}

func TestPanicAfterTheAnswerBeganBreaksItOffAndLogsNothingPrivate(t *testing.T) {
	output, logger := captureProcessLogs(t)
	forwarded := make(chan http.Header, 2)
	router := setupPanicTestRouter(t, panicTestConfig(t, answerBackend(t, forwarded).URL), logger)
	server := httptest.NewServer(breakWrites(router))
	t.Cleanup(server.Close)

	request, token := signedInRequest(t, http.MethodGet, server.URL+"/api/v1/users/me?break=1&q="+privateSearch)
	requireBrokenResponse(t, request)

	header := receive(t, forwarded)
	requireNothingPrivate(t, output.String(), token, header)
	require.NotEmpty(t, header.Get("X-Request-ID"))
	for _, expected := range []string{
		`"msg":"Panic recovered"`, `"panic":"*errors.errorString"`, `"route":"/api/v1/*path"`, "brokenWriter.Write",
		`"request_id":"` + header.Get("X-Request-ID") + `"`,
	} {
		assert.Contains(t, output.String(), expected)
	}

	healthy, _ := signedInRequest(t, http.MethodGet, server.URL+"/api/v1/users/me")
	requireAnswer(t, healthy, http.StatusOK, "complete answer")
}

func TestPanicBeforeTheAnswerIsA500AndTheNextRequestWorks(t *testing.T) {
	output, logger := captureProcessLogs(t)
	hooksMu.Lock()
	previous := optionalAuthHandlerFunc
	optionalAuthHandlerFunc = func(*middleware.JWTMiddleware, context.Context) gin.HandlerFunc {
		return func(c *gin.Context) {
			if c.Query("fail") != "" {
				panic(fmt.Sprintf("auth failed for %s %v", c.Request.URL, c.Request.Header))
			}
		}
	}
	hooksMu.Unlock()
	t.Cleanup(func() {
		hooksMu.Lock()
		optionalAuthHandlerFunc = previous
		hooksMu.Unlock()
	})
	forwarded := make(chan http.Header, 1)
	router := setupPanicTestRouter(t, panicTestConfig(t, answerBackend(t, forwarded).URL), logger)
	server := httptest.NewServer(router)
	t.Cleanup(server.Close)

	request, token := signedInRequest(t, http.MethodGet, server.URL+"/api/public/items?fail=1&q="+privateSearch)
	requireAnswer(t, request, http.StatusInternalServerError, "")

	logged := output.String()
	for _, private := range []string{token, privateSearch, privateCookie, privateCSRF, privateCapability, privateBody} {
		assert.NotContains(t, logged, private)
	}
	for _, expected := range []string{
		`"level":"ERROR"`, `"msg":"Panic recovered"`, `"panic":"string"`, `"method":"GET"`,
		`"route":"/api/public/*path"`, "panic_privacy_test.go",
	} {
		assert.Contains(t, logged, expected)
	}

	healthy, _ := signedInRequest(t, http.MethodGet, server.URL+"/api/public/items")
	requireAnswer(t, healthy, http.StatusOK, "complete answer")
}

// truncatingBackend drops the connection in the middle of a body of unknown
// length, as a backend does that dies during a streamed export.
func truncatingBackend(t *testing.T) *httptest.Server {
	t.Helper()
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, err := io.WriteString(w, "row-1\n")
		assert.NoError(t, err)
		assert.NoError(t, http.NewResponseController(w).Flush())
		panic(http.ErrAbortHandler)
	}))
	t.Cleanup(backend.Close)
	return backend
}

func TestResponseCutOffByTheBackendFailsForTheClient(t *testing.T) {
	_, logger := captureProcessLogs(t)
	cfg := panicTestConfig(t, truncatingBackend(t).URL)
	router := setupPanicTestRouter(t, cfg, logger)

	t.Run("HTTP/1.1", func(t *testing.T) {
		server := httptest.NewServer(router)
		t.Cleanup(server.Close)
		request, err := http.NewRequestWithContext(t.Context(), http.MethodGet, server.URL+"/api/v1/news", http.NoBody)
		require.NoError(t, err)

		response, err := http.DefaultClient.Do(request)

		require.NoError(t, err)
		body, err := io.ReadAll(response.Body)
		assert.ErrorIs(t, err, io.ErrUnexpectedEOF)
		assert.Equal(t, "row-1\n", string(body))
		require.NoError(t, response.Body.Close())
	})

	t.Run("HTTP/3", func(t *testing.T) {
		client, address := serveOverH3(t, cfg, router, logger)
		request, err := http.NewRequestWithContext(t.Context(), http.MethodGet, "https://"+address+"/api/v1/news", http.NoBody)
		require.NoError(t, err)

		// The stream reset may overtake the response head.
		response, err := client.Do(request)
		if err == nil && response != nil {
			_, err = io.ReadAll(response.Body)
			require.NoError(t, response.Body.Close())
		}

		var streamError *http3.Error
		require.ErrorAs(t, err, &streamError, "the client took the cut-off body for a complete one")
		assert.Equal(t, http3.ErrCodeInternalError, streamError.ErrorCode)
	})
}

// serveOverH3 runs the gateway's HTTP/3 listener on a free port of this computer.
func serveOverH3(t *testing.T, cfg *config.Config, router *gin.Engine, logger *slog.Logger) (*http.Client, string) {
	t.Helper()
	socket, err := (&net.ListenConfig{}).ListenPacket(t.Context(), "udp", "127.0.0.1:0")
	require.NoError(t, err)
	t.Cleanup(func() {
		assert.NoError(t, socket.Close())
	})
	trusted := x509.NewCertPool()
	ready := make(chan struct{})
	hooksMu.Lock()
	previous := listenAndServeH3ServerFunc
	listenAndServeH3ServerFunc = func(server *http3.Server) error {
		certificate, parseErr := x509.ParseCertificate(server.TLSConfig.Certificates[0].Certificate[0])
		if parseErr == nil {
			trusted.AddCert(certificate)
		}
		close(ready)
		return server.Serve(socket)
	}
	hooksMu.Unlock()
	t.Cleanup(func() {
		hooksMu.Lock()
		listenAndServeH3ServerFunc = previous
		hooksMu.Unlock()
	})

	listening := *cfg
	listening.H3Enabled = true
	var serving sync.WaitGroup
	server := startH3Server(&serving, &listening, router, logger)
	require.NotNil(t, server)
	transport := &http3.Transport{TLSClientConfig: &tls.Config{RootCAs: trusted, MinVersion: tls.VersionTLS13}}
	t.Cleanup(func() {
		assert.NoError(t, transport.Close())
		assert.NoError(t, server.Close())
		serving.Wait()
	})
	receive(t, ready)
	localAddr := socket.LocalAddr()
	if localAddr == nil {
		t.Fatal("UDP socket returned nil local address")
		return nil, ""
	}
	return &http.Client{Transport: transport, Timeout: 30 * time.Second}, localAddr.String()
}

// The error tracker is a second sink: the same panic reaches it through the
// Sentry middleware.
func TestSentryEventOfAPanicHoldsNothingPrivate(t *testing.T) {
	_, logger := captureProcessLogs(t)
	envelopes := &lockedBuffer{}
	collector := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, copyErr := io.Copy(envelopes, r.Body)
		assert.NoError(t, copyErr)
		w.WriteHeader(http.StatusOK)
	}))
	t.Cleanup(collector.Close)
	forwarded := make(chan http.Header, 1)
	cfg := panicTestConfig(t, answerBackend(t, forwarded).URL)
	cfg.SentryDSN = "http://public@" + collector.Listener.Addr().String() + "/1"
	previous := sentry.CurrentHub().Client()
	initSentry(cfg, logger)
	client := sentry.CurrentHub().Client()
	require.NotNil(t, client)
	require.NotSame(t, previous, client)
	t.Cleanup(func() {
		sentry.CurrentHub().BindClient(previous)
		client.Close()
	})
	router := setupPanicTestRouter(t, cfg, logger)
	server := httptest.NewServer(breakWrites(router))
	t.Cleanup(server.Close)

	request, token := signedInRequest(t, http.MethodGet, server.URL+"/api/v1/users/me?break=1&q="+privateSearch)
	requireBrokenResponse(t, request)
	require.True(t, client.Flush(30*time.Second))

	sent := envelopes.String()
	require.Contains(t, sent, "*errors.errorString", "the event arrived")
	requireNothingPrivate(t, sent, token, receive(t, forwarded))
}

// The trace backend is a third sink: a span that ends during a panic records it.
func TestTraceOfAPanicHoldsNothingPrivate(t *testing.T) {
	_, logger := captureProcessLogs(t)
	exporter := tracetest.NewInMemoryExporter()
	hooksMu.Lock()
	previousExporter := newOTLPTraceExporterFunc
	newOTLPTraceExporterFunc = func(context.Context, ...otlptracegrpc.Option) (sdktrace.SpanExporter, error) {
		return exporter, nil
	}
	hooksMu.Unlock()
	t.Cleanup(func() {
		hooksMu.Lock()
		newOTLPTraceExporterFunc = previousExporter
		hooksMu.Unlock()
	})
	previousProvider, previousPropagator := otel.GetTracerProvider(), otel.GetTextMapPropagator()
	forwarded := make(chan http.Header, 1)
	cfg := panicTestConfig(t, answerBackend(t, forwarded).URL)
	provider, err := initTracer(t.Context(), cfg)
	require.NoError(t, err)
	t.Cleanup(func() {
		assert.NoError(t, provider.Shutdown(context.Background()))
		otel.SetTracerProvider(previousProvider)
		otel.SetTextMapPropagator(previousPropagator)
	})
	router := setupPanicTestRouter(t, cfg, logger)
	server := httptest.NewServer(breakWrites(router))
	t.Cleanup(server.Close)

	request, token := signedInRequest(t, http.MethodGet, server.URL+"/api/v1/users/me?break=1&q="+privateSearch)
	requireBrokenResponse(t, request)
	header := receive(t, forwarded)
	// The server span ends before the connection closes, so it is in the batch.
	require.NoError(t, provider.ForceFlush(t.Context()))

	var exported strings.Builder
	for _, span := range exporter.GetSpans() {
		exported.WriteString(span.Name + " " + span.Status.Description)
		for _, attribute := range span.Attributes {
			exported.WriteString(" " + attribute.Value.String())
		}
		for _, event := range span.Events {
			for _, attribute := range event.Attributes {
				exported.WriteString(" " + attribute.Value.String())
			}
		}
	}
	require.Contains(t, exported.String(), "/api/v1/*path", "the server span arrived")
	requireNothingPrivate(t, exported.String(), token, header)
}

// startSentryCollector runs initSentry against a collector on this computer and
// returns what the collector receives.
func startSentryCollector(t *testing.T, cfg *config.Config, logger *slog.Logger) (*lockedBuffer, *sentry.Client) {
	t.Helper()
	envelopes := &lockedBuffer{}
	collector := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, copyErr := io.Copy(envelopes, r.Body)
		assert.NoError(t, copyErr)
		w.WriteHeader(http.StatusOK)
	}))
	t.Cleanup(collector.Close)
	cfg.SentryDSN = "http://public@" + collector.Listener.Addr().String() + "/1"
	previous := sentry.CurrentHub().Client()
	initSentry(cfg, logger)
	client := sentry.CurrentHub().Client()
	require.NotNil(t, client)
	require.NotSame(t, previous, client)
	t.Cleanup(func() {
		sentry.CurrentHub().BindClient(previous)
		client.Close()
	})
	return envelopes, client
}

// A panic with a string has no exception: without a stack and a route every one
// of them would be the same event, named "string".
func TestSentryEventOfAStringPanicHasItsStackAndRoute(t *testing.T) {
	_, logger := captureProcessLogs(t)
	hooksMu.Lock()
	previous := optionalAuthHandlerFunc
	optionalAuthHandlerFunc = func(*middleware.JWTMiddleware, context.Context) gin.HandlerFunc {
		return func(c *gin.Context) {
			panic(fmt.Sprintf("auth failed for %s %v", c.Request.URL, c.Request.Header))
		}
	}
	hooksMu.Unlock()
	t.Cleanup(func() {
		hooksMu.Lock()
		optionalAuthHandlerFunc = previous
		hooksMu.Unlock()
	})
	forwarded := make(chan http.Header, 1)
	cfg := panicTestConfig(t, answerBackend(t, forwarded).URL)
	envelopes, client := startSentryCollector(t, cfg, logger)
	router := setupPanicTestRouter(t, cfg, logger)
	server := httptest.NewServer(router)
	t.Cleanup(server.Close)

	request, token := signedInRequest(t, http.MethodGet, server.URL+"/api/public/items?q="+privateSearch)
	requireAnswer(t, request, http.StatusInternalServerError, "")
	require.True(t, client.Flush(30*time.Second))

	sent := envelopes.String()
	for _, expected := range []string{
		`"message":"string"`, `"route":"/api/public/*path"`, `"stacktrace"`, "panic_privacy_test.go",
	} {
		assert.Contains(t, sent, expected)
	}
	assert.NotContains(t, sent, "auth failed")
	for _, private := range []string{token, privateSearch, privateCookie, privateCSRF, privateCapability, privateBody} {
		assert.NotContains(t, sent, private)
	}
}

// A client that closes a page in the middle of a download is no error to track.
func TestClientDisconnectSendsNoSentryEvent(t *testing.T) {
	_, logger := captureProcessLogs(t)
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		chunk := bytes.Repeat([]byte("x"), 32<<10)
		for r.Context().Err() == nil {
			if _, err := w.Write(chunk); err != nil {
				return
			}
		}
	}))
	t.Cleanup(backend.Close)
	cfg := panicTestConfig(t, backend.URL)
	envelopes, client := startSentryCollector(t, cfg, logger)
	router := setupPanicTestRouter(t, cfg, logger)
	raised := make(chan any, 1)
	server := httptest.NewServer(reportPanics(router, raised))
	t.Cleanup(server.Close)

	request, _ := signedInRequest(t, http.MethodPost, server.URL+"/api/v1/users/me")
	connection, err := (&net.Dialer{}).DialContext(t.Context(), "tcp", server.Listener.Addr().String())
	require.NoError(t, err)
	require.NoError(t, request.Write(connection))
	status, err := bufio.NewReader(connection).ReadString('\n')
	require.NoError(t, err)
	require.Contains(t, status, "200")
	require.NoError(t, connection.Close())

	// The Sentry middleware sits inside: it has seen the panic by now.
	require.Equal(t, http.ErrAbortHandler, receive(t, raised))
	require.True(t, client.Flush(30*time.Second))
	assert.Empty(t, envelopes.String())
}
