package main

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"net"
	"net/http"
	"os"
	"sync"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/stretchr/testify/require"
	"github.com/university-ecosystem/gateway/internal/config"
)

func TestRunServer_ShutsDownOnInjectedSignal(t *testing.T) {
	quit := make(chan os.Signal, 1)
	done := make(chan error, 1)
	cfg := &config.Config{
		Port:       "0",
		BackendURL: "http://127.0.0.1:1",
	}

	go func() {
		done <- runServer(cfg, gin.New(), slog.New(slog.NewTextHandler(os.Stderr, nil)), quit)
	}()

	quit <- os.Interrupt

	select {
	case err := <-done:
		require.NoError(t, err)
	case <-time.After(2 * time.Second):
		t.Fatal("runServer did not shut down after the injected signal")
	}
}

func TestRunServer_LogsHTTPShutdownError(t *testing.T) {
	hooksMu.Lock()
	oldShutdown := shutdownHTTPServerFunc
	t.Cleanup(func() {
		hooksMu.Lock()
		shutdownHTTPServerFunc = oldShutdown
		hooksMu.Unlock()
	})
	shutdownHTTPServerFunc = func(server *http.Server, ctx context.Context) error {
		// Preserve the injected error without leaking the real listener.
		return errors.Join(
			oldShutdown(server, ctx),
			server.Close(),
			errors.New("synthetic shutdown failure"),
		)
	}
	hooksMu.Unlock()

	quit := make(chan os.Signal, 1)
	done := make(chan error, 1)
	go func() {
		done <- runServer(&config.Config{Port: "0"}, gin.New(), slog.New(slog.NewTextHandler(os.Stderr, nil)), quit)
	}()
	quit <- os.Interrupt

	select {
	case err := <-done:
		require.NoError(t, err)
	case <-time.After(2 * time.Second):
		t.Fatal("runServer did not shut down after the injected signal")
	}
}

func TestShutdownManagedServers_ForcesCloseAndDrainsMetricsInParallel(t *testing.T) {
	apiLn, err := net.Listen("tcp", "127.0.0.1:0")
	require.NoError(t, err)
	t.Cleanup(func() { _ = apiLn.Close() })

	metricsLn, err := net.Listen("tcp", "127.0.0.1:0")
	require.NoError(t, err)
	t.Cleanup(func() { _ = metricsLn.Close() })

	var (
		apiEnteredOnce     sync.Once
		apiReleaseOnce     sync.Once
		metricsEnteredOnce sync.Once
		metricsReleaseOnce sync.Once
	)
	apiEntered := make(chan struct{})
	apiRelease := make(chan struct{})
	metricsEntered := make(chan struct{})
	metricsRelease := make(chan struct{})
	closeAPIRelease := func() { apiReleaseOnce.Do(func() { close(apiRelease) }) }
	closeMetricsRelease := func() { metricsReleaseOnce.Do(func() { close(metricsRelease) }) }

	srv := &http.Server{
		ReadHeaderTimeout: 5 * time.Second,
		Handler: http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			apiEnteredOnce.Do(func() { close(apiEntered) })
			<-apiRelease
			w.WriteHeader(http.StatusOK)
		}),
	}
	metricsSrv := &http.Server{
		ReadHeaderTimeout: 5 * time.Second,
		Handler: http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			metricsEnteredOnce.Do(func() { close(metricsEntered) })
			<-metricsRelease
			w.WriteHeader(http.StatusOK)
		}),
	}

	var serverWG sync.WaitGroup
	serverWG.Add(2)
	go func() {
		defer serverWG.Done()
		_ = srv.Serve(apiLn)
	}()
	go func() {
		defer serverWG.Done()
		_ = metricsSrv.Serve(metricsLn)
	}()

	type httpResult struct {
		statusCode int
		err        error
	}
	client := &http.Client{
		Transport: &http.Transport{
			DisableKeepAlives: true,
		},
	}
	apiRespCh := make(chan httpResult, 1)
	metricsRespCh := make(chan httpResult, 1)

	shutdownCtx, cancelShutdown := context.WithCancel(t.Context())
	shutdownDone := make(chan struct{})
	var (
		shutdownWG sync.WaitGroup
		clientWG   sync.WaitGroup
	)
	t.Cleanup(func() {
		cancelShutdown()
		closeAPIRelease()
		closeMetricsRelease()
		_ = srv.Close()
		_ = metricsSrv.Close()
		serverWG.Wait()
		shutdownWG.Wait()
		clientWG.Wait()
		client.CloseIdleConnections()
	})

	startRequest := func(url string, out chan<- httpResult) {
		clientWG.Add(1)
		go func() {
			defer clientWG.Done()
			req, reqErr := http.NewRequestWithContext(t.Context(), http.MethodGet, url, nil)
			if reqErr != nil {
				out <- httpResult{err: reqErr}
				return
			}
			resp, doErr := client.Do(req)
			if doErr != nil {
				out <- httpResult{err: doErr}
				return
			}
			statusCode := resp.StatusCode
			_ = resp.Body.Close()
			out <- httpResult{statusCode: statusCode}
		}()
	}

	startRequest("http://"+apiLn.Addr().String(), apiRespCh)
	startRequest("http://"+metricsLn.Addr().String(), metricsRespCh)

	select {
	case <-apiEntered:
	case <-time.After(2 * time.Second):
		t.Fatal("API request did not reach handler")
	}
	select {
	case <-metricsEntered:
	case <-time.After(2 * time.Second):
		t.Fatal("metrics request did not reach handler")
	}

	shutdownWG.Add(1)
	go func() {
		defer shutdownWG.Done()
		defer close(shutdownDone)
		shutdownManagedServers(shutdownCtx, slog.New(slog.NewTextHandler(io.Discard, nil)), srv, metricsSrv)
	}()

	require.Eventually(t, func() bool {
		conn, dialErr := net.DialTimeout("tcp", metricsLn.Addr().String(), 50*time.Millisecond)
		if dialErr != nil {
			return true
		}
		_ = conn.Close()
		return false
	}, 2*time.Second, 10*time.Millisecond, "metrics listener should stop accepting connections while API server is still blocked")

	closeMetricsRelease()
	select {
	case res := <-metricsRespCh:
		require.NoError(t, res.err)
		require.Equal(t, http.StatusOK, res.statusCode)
	case <-time.After(2 * time.Second):
		t.Fatal("in-flight metrics request did not complete after release")
	}

	cancelShutdown()
	select {
	case <-shutdownDone:
	case <-time.After(2 * time.Second):
		t.Fatal("shutdownManagedServers did not return after shutdown context cancellation")
	}

	select {
	case res := <-apiRespCh:
		require.Error(t, res.err)
	case <-time.After(2 * time.Second):
		t.Fatal("in-flight API request did not terminate after shutdown context cancellation")
	}
}
