package main

import (
	"context"
	"crypto/rsa"
	"errors"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"github.com/minio/minio-go/v7"
	"github.com/redis/go-redis/v9"
	"github.com/stretchr/testify/require"
	"go.temporal.io/sdk/client"
	"go.temporal.io/sdk/worker"
	"google.golang.org/grpc"
	"google.golang.org/grpc/health"

	"github.com/university-ecosystem/file-processor/internal/config"
)

type recordingWorker struct {
	worker.Worker
	registerWorkflowCalled bool
	registerActivityCalled bool
}

func (w *recordingWorker) RegisterWorkflow(any) { w.registerWorkflowCalled = true }
func (w *recordingWorker) RegisterActivity(any) { w.registerActivityCalled = true }

func TestNewMetricsServer_ConfiguresTimeoutsAndServesOnlyMetrics(t *testing.T) {
	srv := newMetricsServer(&config.Config{MetricsPort: "8080"})

	require.Equal(t, ":8080", srv.Addr)
	require.Equal(t, 5*time.Second, srv.ReadHeaderTimeout)
	require.Equal(t, 15*time.Second, srv.ReadTimeout)
	require.Equal(t, 35*time.Second, srv.WriteTimeout)
	require.Equal(t, 120*time.Second, srv.IdleTimeout)
	require.Equal(t, 1<<13, srv.MaxHeaderBytes)

	for path, wantStatus := range map[string]int{
		"/metrics": http.StatusOK,
		"/graphql": http.StatusNotFound,
	} {
		rec := httptest.NewRecorder()
		srv.Handler.ServeHTTP(rec, httptest.NewRequestWithContext(t.Context(), http.MethodGet, path, nil))
		require.Equal(t, wantStatus, rec.Code, path)
	}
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

func TestRunMain_StopsServersBeforeTemporalAndClosesJWKSLast(t *testing.T) {
	configureRunMainStubs(t)

	redisServer := newCoverageRedisServer(t, "active")
	t.Setenv("FP_REVOCATION_REDIS_URL", "redis://"+redisServer.addr()+"/0")

	var (
		mu     sync.Mutex
		events []string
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
	setupGRPCServerFunc = func(context.Context, *config.Config, *rsa.PublicKey, client.Client, ...any) (*grpc.Server, *health.Server, error) {
		return grpc.NewServer(), nil, nil
	}
	runServersFunc = func(serverCtx context.Context, _ *grpc.Server, _ *health.Server, _ *http.Server, _ *config.Config, _ *slog.Logger) error {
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
	gotEvents := append([]string(nil), events...)
	mu.Unlock()

	require.Equal(t, []string{"servers_done", "temporal_worker_stop", "redis_close", "jwks_close"}, gotEvents)
}

func TestRunServers_ClosesMetricsServerAndCancelsHandlerContextOnShutdownError(t *testing.T) {
	oldListen := metricsListenAndServeFunc
	oldShutdown := metricsShutdownFunc
	t.Cleanup(func() {
		metricsListenAndServeFunc = oldListen
		metricsShutdownFunc = oldShutdown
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

	metricsSrv := &http.Server{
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

	metricsListenAndServeFunc = func(srv *http.Server) error {
		return srv.Serve(httpLis)
	}
	metricsShutdownFunc = func(srv *http.Server, shutdownCtx context.Context) error {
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
		_ = metricsSrv.Close()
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
	cfg := &config.Config{GRPCPort: "0", MetricsPort: "0"}
	runStarted = true
	go func() {
		runErrCh <- runServers(runCtx, grpcSrv, nil, metricsSrv, cfg, discardLogger())
	}()

	req, err := http.NewRequestWithContext(t.Context(), http.MethodGet, "http://"+httpLis.Addr().String()+"/metrics", nil)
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
