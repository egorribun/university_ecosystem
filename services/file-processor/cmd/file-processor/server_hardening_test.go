package main

import (
	"context"
	"crypto/rand"
	"crypto/rsa"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"
	"github.com/minio/minio-go/v7"
	"github.com/nats-io/nats.go"
	"github.com/stretchr/testify/require"
	"go.temporal.io/sdk/client"
	"go.temporal.io/sdk/worker"
	"google.golang.org/grpc"

	"github.com/university-ecosystem/file-processor/internal/config"
	"github.com/university-ecosystem/services/pkg/spiffe"
)

type closeErrBody struct {
	io.Reader
}

func (b closeErrBody) Close() error { return errors.New("close failed") }

type deadlineCaptureLogHandler struct {
	hasDeadline bool
	seen        bool
}

func (h *deadlineCaptureLogHandler) Enabled(context.Context, slog.Level) bool { return true }
func (h *deadlineCaptureLogHandler) Handle(ctx context.Context, _ slog.Record) error {
	_, h.hasDeadline = ctx.Deadline()
	h.seen = true
	return nil
}
func (h *deadlineCaptureLogHandler) WithAttrs([]slog.Attr) slog.Handler { return h }
func (h *deadlineCaptureLogHandler) WithGroup(string) slog.Handler      { return h }

type recordingWorker struct {
	worker.Worker
	registerWorkflowCalled bool
	registerActivityCalled bool
}

func (w *recordingWorker) RegisterWorkflow(any) { w.registerWorkflowCalled = true }
func (w *recordingWorker) RegisterActivity(any) { w.registerActivityCalled = true }

func TestSetupGraphQLServer_ConfiguresTimeoutsAndAppliesRequestTimeoutBeforeBodyRead(t *testing.T) {
	useRepositoryGraphQLSchema(t)

	key, err := rsa.GenerateKey(rand.Reader, 2048)
	require.NoError(t, err)

	cfg := &config.Config{
		GraphQLPort: "8080",
		Environment: "testing",
		JWTAudience: defaultJWTAudience,
		JWTIssuer:   "university-ecosystem",
	}
	srv, err := setupGraphQLServer(
		context.Background(),
		cfg,
		&key.PublicKey,
		nil,
		discardLogger(),
		jwtAuthOptions{Audience: defaultJWTAudience, Issuer: "university-ecosystem", RequireRS256: true},
	)
	require.NoError(t, err)

	require.Equal(t, 5*time.Second, srv.ReadHeaderTimeout)
	require.Equal(t, 15*time.Second, srv.ReadTimeout)
	require.Equal(t, 35*time.Second, srv.WriteTimeout)
	require.Equal(t, 120*time.Second, srv.IdleTimeout)
	require.Equal(t, 1<<13, srv.MaxHeaderBytes)

	claims := validAuthClaims("user-123", "11111111-1111-4111-8111-111111111111")
	claims["iss"] = "university-ecosystem"
	token := jwt.NewWithClaims(jwt.SigningMethodRS256, claims)
	signed, err := token.SignedString(key)
	require.NoError(t, err)

	oldDefault := slog.Default()
	capture := &deadlineCaptureLogHandler{}
	slog.SetDefault(slog.New(capture))
	t.Cleanup(func() { slog.SetDefault(oldDefault) })

	// Sending a GET request with a body whose Close() returns an error triggers
	// MaxQueryDepthMiddleware's body-close warning using r.Context() BEFORE
	// MaxQueryDepthMiddleware invokes its downstream next handler. That proves
	// RequestTimeoutMiddleware wraps MaxQueryDepthMiddleware (not vice-versa).
	req := httptest.NewRequest(http.MethodGet, "/graphql", closeErrBody{Reader: strings.NewReader("{}")})
	req.Header.Set("Authorization", "Bearer "+signed)
	rec := httptest.NewRecorder()
	srv.Handler.ServeHTTP(rec, req)

	require.Equal(t, http.StatusMethodNotAllowed, rec.Code)
	require.True(t, capture.seen, "expected MaxQueryDepthMiddleware body-close warning")
	require.True(t, capture.hasDeadline, "expected RequestTimeoutMiddleware deadline before MaxQueryDepthMiddleware")
}

func TestSetupTemporalWorker_SetsBoundedConcurrencyOptions(t *testing.T) {
	oldNewWorker := newWorkerFunc
	oldBuildMinIO := buildMinIOClientFunc
	t.Cleanup(func() {
		newWorkerFunc = oldNewWorker
		buildMinIOClientFunc = oldBuildMinIO
	})

	var captured worker.Options
	newWorkerFunc = func(_ client.Client, _ string, opts worker.Options) worker.Worker {
		captured = opts
		return &recordingWorker{}
	}
	buildMinIOClientFunc = func(*config.Config) (*minio.Client, error) {
		return nil, errors.New("stop after worker.New")
	}

	c, err := client.NewLazyClient(client.Options{HostPort: "127.0.0.1:7233"})
	require.NoError(t, err)
	_, _, err = setupTemporalWorker(context.Background(), c, &config.Config{}, discardLogger())
	require.Error(t, err)
	require.Equal(t, 16, captured.MaxConcurrentActivityExecutionSize)
	require.Equal(t, 32, captured.MaxConcurrentWorkflowTaskExecutionSize)

	_, _, err = setupTemporalWorker(context.Background(), c, &config.Config{MaxConcurrentActivities: 24}, discardLogger())
	require.Error(t, err)
	require.Equal(t, 24, captured.MaxConcurrentActivityExecutionSize)
	require.Equal(t, 32, captured.MaxConcurrentWorkflowTaskExecutionSize)
}

type subReturningLegacyJetStream struct {
	fakeLegacyNatsJetStream
	sub *nats.Subscription
}

func (s *subReturningLegacyJetStream) QueueSubscribe(subject, queue string, cb nats.MsgHandler, opts ...nats.SubOpt) (*nats.Subscription, error) {
	_, err := s.fakeLegacyNatsJetStream.QueueSubscribe(subject, queue, cb, opts...)
	if err != nil {
		return nil, err
	}
	return s.sub, nil
}

func TestStartNatsSubscriber_StopDrainsSubscriptionAndLogsDrainError(t *testing.T) {
	oldConnect := connectLegacyNats
	oldDrain := drainSubscriptionFunc
	t.Cleanup(func() {
		connectLegacyNats = oldConnect
		drainSubscriptionFunc = oldDrain
	})

	js := &subReturningLegacyJetStream{sub: &nats.Subscription{}}
	conn := &fakeLegacyNatsConnection{js: js, closed: make(chan struct{})}
	connectLegacyNats = func(_ string, _ ...nats.Option) (legacyNatsConnection, error) {
		return conn, nil
	}

	require.Error(t, drainSubscriptionFunc(&nats.Subscription{}))

	drainCalls := 0
	drainSubscriptionFunc = func(sub *nats.Subscription) error {
		drainCalls++
		require.Same(t, js.sub, sub)
		return errors.New("drain failed")
	}

	stopNats, err := startNatsSubscriber(context.Background(), &config.Config{Environment: "testing"}, nil, discardLogger())
	require.NoError(t, err)
	stopNats()
	// Second call is idempotent via sync.Once.
	stopNats()
	require.Equal(t, 1, drainCalls)
	select {
	case <-conn.closed:
	default:
		t.Fatal("expected NATS connection to be closed after drain")
	}
}

func TestRSAKeySetStoreWait_JoinsRefresherAndHandlesNil(t *testing.T) {
	var nilStore *rsaKeySetStore
	require.NotPanics(t, func() { nilStore.Wait() })

	ctx, cancel := context.WithCancel(context.Background())
	store := newRSAKeySetStore()
	startJWKSRefresher(ctx, "http://127.0.0.1:1/jwks", time.Hour, store, discardLogger())
	cancel()

	done := make(chan struct{})
	go func() {
		store.Wait()
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for JWKS refresher WaitGroup")
	}
}

type orderRecordingWorker struct {
	worker.Worker
	events *[]string
}

func (w *orderRecordingWorker) Start() error { return nil }
func (w *orderRecordingWorker) Stop()        { *w.events = append(*w.events, "temporal_worker_stop") }

func TestRunMain_DrainsNatsBeforeStoppingTemporalAndClosesJWKSLast(t *testing.T) {
	configureRunMainStubs(t)

	var events []string
	oldNewJWKS := newJWKSHTTPClientFunc
	t.Cleanup(func() { newJWKSHTTPClientFunc = oldNewJWKS })

	newJWKSHTTPClientFunc = func(context.Context, *config.Config, *slog.Logger) (*http.Client, func() error, error) {
		return &http.Client{}, func() error {
			events = append(events, "jwks_close")
			return nil
		}, nil
	}
	startTemporalWorkerFunc = func(context.Context, *config.Config, *slog.Logger) (client.Client, worker.Worker, error) {
		c, err := client.NewLazyClient(client.Options{HostPort: "127.0.0.1:7233"})
		if err != nil {
			return nil, nil, err
		}
		return c, &orderRecordingWorker{events: &events}, nil
	}
	startNatsSubscriberFunc = func(context.Context, *config.Config, client.Client, *slog.Logger, ...any) (func(), error) {
		return func() {
			events = append(events, "nats_stop")
		}, nil
	}
	initSpiffeClientFunc = func(context.Context, *config.Config, *slog.Logger) (*spiffe.Client, error) {
		return nil, nil
	}
	setupGRPCServerFunc = func(context.Context, *config.Config, *rsa.PublicKey, client.Client, ...any) (*grpc.Server, error) {
		return grpc.NewServer(), nil
	}
	setupGraphQLServerFunc = func(context.Context, *config.Config, *rsa.PublicKey, client.Client, ...any) (*http.Server, error) {
		return &http.Server{ReadHeaderTimeout: time.Second}, nil
	}
	runServersFunc = func(context.Context, *grpc.Server, *http.Server, *config.Config, *slog.Logger) error {
		events = append(events, "servers_done")
		return nil
	}

	require.NoError(t, runMain(context.Background()))
	require.Equal(t, []string{"servers_done", "nats_stop", "temporal_worker_stop", "jwks_close"}, events)
}
