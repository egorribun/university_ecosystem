package main

import (
	"context"
	"net"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"github.com/university-ecosystem/file-processor/internal/config"
	"google.golang.org/grpc"
	"google.golang.org/grpc/credentials/insecure"
	"google.golang.org/grpc/health"
	"google.golang.org/grpc/health/grpc_health_v1"
)

// a Health.Watch stream stays open until its client disconnects, so an
// unbounded GracefulStop used to block shutdown while the watcher stayed connected.
func TestStopGRPCServerForcesStopWhileHealthWatchStaysOpen(t *testing.T) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	require.NoError(t, err)

	server := grpc.NewServer()
	healthServer := health.NewServer()
	grpc_health_v1.RegisterHealthServer(server, healthServer)
	healthServer.SetServingStatus("", grpc_health_v1.HealthCheckResponse_SERVING)
	served := make(chan struct{})
	go func() {
		defer close(served)
		_ = server.Serve(listener)
	}()

	conn, err := grpc.NewClient(
		listener.Addr().String(),
		grpc.WithTransportCredentials(insecure.NewCredentials()),
	)
	require.NoError(t, err)
	defer func() { require.NoError(t, conn.Close()) }()

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	watch, err := grpc_health_v1.NewHealthClient(conn).Watch(
		ctx,
		&grpc_health_v1.HealthCheckRequest{},
	)
	require.NoError(t, err)
	first, err := watch.Recv()
	require.NoError(t, err)
	require.Equal(t, grpc_health_v1.HealthCheckResponse_SERVING, first.GetStatus())

	stopped := make(chan struct{})
	go func() {
		defer close(stopped)
		stopGRPCServer(server, 50*time.Millisecond, discardLogger())
	}()
	select {
	case <-stopped:
	case <-time.After(5 * time.Second):
		t.Fatal("stopGRPCServer blocked on an open Health.Watch stream")
	}
	<-served

	_, err = watch.Recv()
	require.Error(t, err, "the forced stop must end the watch stream")
}

func TestStopGRPCServerReturnsImmediatelyWhenCallsDrain(t *testing.T) {
	server := grpc.NewServer()

	stopped := make(chan struct{})
	go func() {
		defer close(stopped)
		stopGRPCServer(server, time.Minute, discardLogger())
	}()
	select {
	case <-stopped:
	case <-time.After(5 * time.Second):
		t.Fatal("stopGRPCServer did not return for an idle server")
	}
}

func TestRunServers_MarksHealthNotServingBeforeDraining(t *testing.T) {
	oldGRPCServe := grpcServeFunc
	oldMetricsServe := metricsListenAndServeFunc
	oldMetricsShutdown := metricsShutdownFunc
	t.Cleanup(func() {
		grpcServeFunc = oldGRPCServe
		metricsListenAndServeFunc = oldMetricsServe
		metricsShutdownFunc = oldMetricsShutdown
	})

	servingAddr := make(chan string, 1)
	grpcServeFunc = func(server *grpc.Server, listener net.Listener) error {
		servingAddr <- listener.Addr().String()
		return oldGRPCServe(server, listener)
	}
	metricsListenAndServeFunc = func(*http.Server) error {
		return http.ErrServerClosed
	}
	metricsShutdownFunc = func(*http.Server, context.Context) error {
		return nil
	}

	cfg := &config.Config{
		Environment: "testing",
		GRPCPort:    "0",
		MetricsPort: "0",
		JWTSecret:   strings.Repeat("a", 32),
	}
	logger := discardLogger()
	grpcSrv, healthSrv, err := setupGRPCServer(context.Background(), cfg, nil, nil, logger)
	require.NoError(t, err)

	runCtx, cancelRun := context.WithCancel(context.Background())
	runErrCh := make(chan error, 1)
	runFinished := false
	defer func() {
		if runFinished {
			return
		}
		cancelRun()
		select {
		case <-runErrCh:
		case <-time.After(5 * time.Second):
			t.Error("runServers did not finish during cleanup")
		}
	}()

	go func() {
		runErrCh <- runServers(runCtx, grpcSrv, healthSrv, newMetricsServer(cfg), cfg, logger)
	}()

	var addr string
	select {
	case addr = <-servingAddr:
	case runErr := <-runErrCh:
		runFinished = true
		t.Fatalf("runServers exited before gRPC server started: %v", runErr)
	case <-time.After(5 * time.Second):
		t.Fatal("gRPC server did not start within 5 seconds")
	}

	_, port, err := net.SplitHostPort(addr)
	require.NoError(t, err)
	conn, err := grpc.NewClient(
		net.JoinHostPort("127.0.0.1", port),
		grpc.WithTransportCredentials(insecure.NewCredentials()),
	)
	require.NoError(t, err)
	defer func() { assert.NoError(t, conn.Close()) }()

	healthClient := grpc_health_v1.NewHealthClient(conn)
	checkCtx, cancelCheck := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancelCheck()
	checkResp, err := healthClient.Check(checkCtx, &grpc_health_v1.HealthCheckRequest{})
	require.NoError(t, err)
	require.Equal(t, grpc_health_v1.HealthCheckResponse_SERVING, checkResp.GetStatus())

	watchCtx, cancelWatch := context.WithCancel(context.Background())
	defer cancelWatch()
	watch, err := healthClient.Watch(watchCtx, &grpc_health_v1.HealthCheckRequest{})
	require.NoError(t, err)
	first, err := watch.Recv()
	require.NoError(t, err)
	require.Equal(t, grpc_health_v1.HealthCheckResponse_SERVING, first.GetStatus())

	type watchUpdate struct {
		status grpc_health_v1.HealthCheckResponse_ServingStatus
		err    error
	}
	next := make(chan watchUpdate, 1)
	var recvWg sync.WaitGroup
	recvWg.Add(1)
	defer func() {
		cancelWatch()
		recvWg.Wait()
	}()
	go func() {
		defer recvWg.Done()
		resp, recvErr := watch.Recv()
		next <- watchUpdate{status: resp.GetStatus(), err: recvErr}
	}()

	cancelRun()

	select {
	case update := <-next:
		require.NoError(t, update.err, "health watch must report NOT_SERVING instead of closing before drain")
		require.Equal(t, grpc_health_v1.HealthCheckResponse_NOT_SERVING, update.status)
	case <-time.After(2 * time.Second):
		t.Fatal("health watch did not transition to NOT_SERVING before graceful drain completed")
	}

	svcCheckCtx, cancelSvcCheck := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancelSvcCheck()
	svcCheckResp, err := healthSrv.Check(svcCheckCtx, &grpc_health_v1.HealthCheckRequest{
		Service: "file_processor.v1.FileProcessingService",
	})
	require.NoError(t, err)
	require.Equal(t, grpc_health_v1.HealthCheckResponse_NOT_SERVING, svcCheckResp.GetStatus())

	select {
	case runErr := <-runErrCh:
		runFinished = true
		t.Fatalf("runServers exited while the Health.Watch stream was still open: %v", runErr)
	default:
	}

	cancelWatch()
	recvWg.Wait()

	select {
	case runErr := <-runErrCh:
		runFinished = true
		require.NoError(t, runErr)
	case <-time.After(5 * time.Second):
		t.Fatal("runServers did not finish after Health.Watch closed")
	}
}

func TestRunServers_ShutsDownGRPCAndMetricsInParallel(t *testing.T) {
	oldGRPCServe := grpcServeFunc
	oldMetricsServe := metricsListenAndServeFunc
	oldMetricsShutdown := metricsShutdownFunc
	t.Cleanup(func() {
		grpcServeFunc = oldGRPCServe
		metricsListenAndServeFunc = oldMetricsServe
		metricsShutdownFunc = oldMetricsShutdown
	})

	servingAddr := make(chan string, 1)
	grpcServeDone := make(chan struct{})
	grpcServeFunc = func(server *grpc.Server, listener net.Listener) error {
		defer close(grpcServeDone)
		servingAddr <- listener.Addr().String()
		return oldGRPCServe(server, listener)
	}
	metricsListenAndServeFunc = func(*http.Server) error {
		return http.ErrServerClosed
	}
	metricsShutdownStarted := make(chan struct{})
	releaseMetrics := make(chan struct{})
	var startOnce sync.Once
	var releaseOnce sync.Once
	closeReleaseMetrics := func() {
		releaseOnce.Do(func() {
			close(releaseMetrics)
		})
	}
	t.Cleanup(closeReleaseMetrics)
	metricsShutdownFunc = func(*http.Server, context.Context) error {
		startOnce.Do(func() {
			close(metricsShutdownStarted)
		})
		<-releaseMetrics
		return nil
	}

	cfg := &config.Config{
		Environment: "testing",
		GRPCPort:    "0",
		MetricsPort: "0",
		JWTSecret:   strings.Repeat("a", 32),
	}
	logger := discardLogger()
	grpcSrv, healthSrv, err := setupGRPCServer(context.Background(), cfg, nil, nil, logger)
	require.NoError(t, err)

	runCtx, cancelRun := context.WithCancel(context.Background())
	runErrCh := make(chan error, 1)
	runFinished := false
	defer func() {
		if runFinished {
			return
		}
		closeReleaseMetrics()
		cancelRun()
		select {
		case <-runErrCh:
		case <-time.After(5 * time.Second):
			t.Error("runServers did not finish during cleanup")
		}
	}()

	go func() {
		runErrCh <- runServers(runCtx, grpcSrv, healthSrv, newMetricsServer(cfg), cfg, logger)
	}()

	var addr string
	select {
	case addr = <-servingAddr:
	case runErr := <-runErrCh:
		runFinished = true
		t.Fatalf("runServers exited before gRPC server started: %v", runErr)
	case <-time.After(5 * time.Second):
		t.Fatal("gRPC server did not start within 5 seconds")
	}

	_, port, err := net.SplitHostPort(addr)
	require.NoError(t, err)
	conn, err := grpc.NewClient(
		net.JoinHostPort("127.0.0.1", port),
		grpc.WithTransportCredentials(insecure.NewCredentials()),
	)
	require.NoError(t, err)
	defer func() { assert.NoError(t, conn.Close()) }()

	healthClient := grpc_health_v1.NewHealthClient(conn)
	checkCtx, cancelCheck := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancelCheck()
	checkResp, err := healthClient.Check(checkCtx, &grpc_health_v1.HealthCheckRequest{})
	require.NoError(t, err)
	require.Equal(t, grpc_health_v1.HealthCheckResponse_SERVING, checkResp.GetStatus())

	watchCtx, cancelWatch := context.WithCancel(context.Background())
	defer cancelWatch()
	watch, err := healthClient.Watch(watchCtx, &grpc_health_v1.HealthCheckRequest{})
	require.NoError(t, err)
	first, err := watch.Recv()
	require.NoError(t, err)
	require.Equal(t, grpc_health_v1.HealthCheckResponse_SERVING, first.GetStatus())

	var recvWg sync.WaitGroup
	recvWg.Add(1)
	defer func() {
		cancelWatch()
		recvWg.Wait()
	}()
	go func() {
		defer recvWg.Done()
		_, _ = watch.Recv()
	}()

	cancelRun()

	select {
	case <-metricsShutdownStarted:
	case <-time.After(2 * time.Second):
		t.Fatal("metrics server shutdown waited for gRPC server drain instead of running in parallel")
	}

	select {
	case runErr := <-runErrCh:
		runFinished = true
		t.Fatalf("runServers exited while the Health.Watch stream was still open: %v", runErr)
	default:
	}

	cancelWatch()
	recvWg.Wait()

	select {
	case <-grpcServeDone:
	case <-time.After(5 * time.Second):
		t.Fatal("gRPC server shutdown waited for metrics server shutdown instead of running in parallel")
	}

	select {
	case runErr := <-runErrCh:
		runFinished = true
		t.Fatalf("runServers exited while metrics server shutdown was still blocked: %v", runErr)
	default:
	}

	closeReleaseMetrics()

	select {
	case runErr := <-runErrCh:
		runFinished = true
		require.NoError(t, runErr)
	case <-time.After(5 * time.Second):
		t.Fatal("runServers did not finish after metrics server shutdown completed")
	}
}
