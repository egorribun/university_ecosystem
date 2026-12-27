package main

import (
	"context"
	"crypto/rand"
	"crypto/rsa"
	"errors"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"
	"github.com/minio/minio-go/v7"
	"github.com/nats-io/nats.go"
	"github.com/redis/go-redis/v9"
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
	require.Equal(t, 1, captured.MaxConcurrentActivityExecutionSize)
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
	record func(string)
}

func (w *orderRecordingWorker) Start() error { return nil }
func (w *orderRecordingWorker) Stop()        { w.record("temporal_worker_stop") }

func TestRunMain_DrainsNatsBeforeStoppingTemporalAndClosesJWKSLast(t *testing.T) {
	configureRunMainStubs(t)

	redisServer := newCoverageRedisServer(t, "active")
	t.Setenv("FP_REVOCATION_REDIS_URL", "redis://"+redisServer.addr()+"/0")

	var (
		mu                      sync.Mutex
		events                  []string
		natsCtx                 context.Context
		parentCtxErrDuringDrain error
		natsCtxErrDuringDrain   error
	)
	recordEvent := func(event string) {
		mu.Lock()
		events = append(events, event)
		mu.Unlock()
	}

	oldNewJWKS := newJWKSHTTPClientFunc
	oldCloseRevocationRedis := closeRevocationRedisClientFunc
	t.Cleanup(func() {
		newJWKSHTTPClientFunc = oldNewJWKS
		closeRevocationRedisClientFunc = oldCloseRevocationRedis
	})

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	closeRevocationRedisClientFunc = func(c *redis.Client) error {
		recordEvent("redis_close")
		return oldCloseRevocationRedis(c)
	}
	newJWKSHTTPClientFunc = func(context.Context, *config.Config, *slog.Logger) (*http.Client, func() error, error) {
		return &http.Client{}, func() error {
			recordEvent("jwks_close")
			return nil
		}, nil
	}
	startTemporalWorkerFunc = func(context.Context, *config.Config, *slog.Logger) (client.Client, worker.Worker, error) {
		c, err := client.NewLazyClient(client.Options{HostPort: "127.0.0.1:7233"})
		if err != nil {
			return nil, nil, err
		}
		return c, &orderRecordingWorker{record: recordEvent}, nil
	}
	startNatsSubscriberFunc = func(subCtx context.Context, _ *config.Config, _ client.Client, _ *slog.Logger, _ ...any) (func(), error) {
		mu.Lock()
		natsCtx = subCtx
		mu.Unlock()
		return func() {
			mu.Lock()
			parentCtxErrDuringDrain = ctx.Err()
			natsCtxErrDuringDrain = subCtx.Err()
			events = append(events, "nats_stop")
			mu.Unlock()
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
	runServersFunc = func(serverCtx context.Context, _ *grpc.Server, _ *http.Server, _ *config.Config, _ *slog.Logger) error {
		cancel()
		select {
		case <-serverCtx.Done():
		case <-t.Context().Done():
			return t.Context().Err()
		}
		recordEvent("servers_done")
		return nil
	}

	require.NoError(t, runMain(ctx))

	mu.Lock()
	gotNatsCtx := natsCtx
	gotParentErr := parentCtxErrDuringDrain
	gotNatsErr := natsCtxErrDuringDrain
	gotEvents := append([]string(nil), events...)
	mu.Unlock()

	require.NotNil(t, gotNatsCtx)
	require.ErrorIs(t, gotParentErr, context.Canceled)
	require.NoError(t, gotNatsErr, "subscriber context must not be canceled while stopNats drains")
	require.ErrorIs(t, gotNatsCtx.Err(), context.Canceled, "subscriber context must be canceled after stopNats finishes")
	require.Equal(t, []string{"nats_stop", "servers_done", "temporal_worker_stop", "redis_close", "jwks_close"}, gotEvents)
}

func TestRunServers_ClosesGraphQLServerAndCancelsHandlerContextOnShutdownError(t *testing.T) {
	oldListen := graphqlListenAndServeFunc
	oldShutdown := graphqlShutdownFunc
	t.Cleanup(func() {
		graphqlListenAndServeFunc = oldListen
		graphqlShutdownFunc = oldShutdown
	})

	httpLis, err := net.Listen("tcp", "127.0.0.1:0")
	require.NoError(t, err)
	t.Cleanup(func() { _ = httpLis.Close() })

	handlerEntered := make(chan struct{})
	handlerExited := make(chan struct{})
	releaseHandler := make(chan struct{})
	var releaseOnce sync.Once
	release := func() { releaseOnce.Do(func() { close(releaseHandler) }) }
	reqCtxCh := make(chan context.Context, 1)
	clientDone := make(chan error, 1)
	runErrCh := make(chan error, 1)

	graphqlSrv := &http.Server{
		ReadHeaderTimeout: time.Second,
		Handler: http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
			defer close(handlerExited)
			reqCtxCh <- r.Context()
			close(handlerEntered)
			select {
			case <-r.Context().Done():
			case <-releaseHandler:
			}
		}),
	}

	graphqlListenAndServeFunc = func(srv *http.Server) error {
		return srv.Serve(httpLis)
	}
	graphqlShutdownFunc = func(srv *http.Server, shutdownCtx context.Context) error {
		// Use an already-canceled context so Shutdown closes the listener and
		// returns context.Canceled immediately while leaving the active
		// connection open unless runServers closes the server.
		expiredCtx, cancelExpired := context.WithCancel(shutdownCtx)
		cancelExpired()
		return srv.Shutdown(expiredCtx)
	}

	runCtx, cancelRun := context.WithCancel(context.Background())
	defer cancelRun()

	var (
		runStarted    bool
		runWaited     bool
		clientStarted bool
		clientWaited  bool
		handlerWaited bool
	)
	t.Cleanup(func() {
		release()
		_ = graphqlSrv.Close()
		cancelRun()
		if runStarted && !runWaited {
			<-runErrCh
		}
		if clientStarted && !clientWaited {
			<-clientDone
		}
		if !handlerWaited {
			select {
			case <-handlerEntered:
				<-handlerExited
			default:
			}
		}
	})

	grpcSrv := grpc.NewServer()
	cfg := &config.Config{GRPCPort: "0", GraphQLPort: "0"}
	runStarted = true
	go func() {
		runErrCh <- runServers(runCtx, grpcSrv, graphqlSrv, cfg, discardLogger())
	}()

	req, err := http.NewRequestWithContext(t.Context(), http.MethodGet, "http://"+httpLis.Addr().String()+"/graphql", nil)
	require.NoError(t, err)
	httpClient := &http.Client{}
	clientStarted = true
	go func() {
		resp, doErr := httpClient.Do(req)
		if resp != nil {
			_ = resp.Body.Close()
		}
		clientDone <- doErr
	}()

	select {
	case <-handlerEntered:
	case <-t.Context().Done():
		t.Fatal("timed out waiting for HTTP handler to start")
	}
	reqCtx := <-reqCtxCh

	cancelRun()

	var runErr error
	select {
	case runErr = <-runErrCh:
		runWaited = true
	case <-t.Context().Done():
		t.Fatal("timed out waiting for runServers to return")
	}
	require.NoError(t, runErr)

	require.ErrorIs(t, reqCtx.Err(), context.Canceled, "blocked HTTP handler request context must be canceled after runServers returns")

	select {
	case <-handlerExited:
		handlerWaited = true
	case <-t.Context().Done():
		t.Fatal("timed out waiting for HTTP handler to exit")
	}

	var clientErr error
	select {
	case clientErr = <-clientDone:
		clientWaited = true
	case <-t.Context().Done():
		t.Fatal("timed out waiting for HTTP client request to fail")
	}
	require.Error(t, clientErr)
}
