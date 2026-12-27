package main

import (
	"context"
	"errors"
	"maps"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/spiffe/go-spiffe/v2/spiffeid"
	"github.com/spiffe/go-spiffe/v2/workloadapi"
	"github.com/stretchr/testify/require"
)

func proxyEnvironment() map[string]string {
	return map[string]string{
		"SSR_MTLS_ENABLED":        "true",
		"SSR_BACKEND_ORIGIN":      "https://backend:8000",
		"SPIFFE_ENDPOINT_SOCKET":  "unix:///run/spire/agent.sock",
		"SSR_SPIFFE_TRUST_DOMAIN": "university.ecosystem",
		"SSR_SPIFFE_ID":           "spiffe://university.ecosystem/frontend",
		"SSR_BACKEND_SPIFFE_ID":   "spiffe://university.ecosystem/backend",
	}
}

func mapGetenv(env map[string]string) func(string) string {
	return func(key string) string {
		return env[key]
	}
}

func mustParseURL(t *testing.T, raw string) *url.URL {
	t.Helper()
	parsed, err := url.Parse(raw)
	require.NoError(t, err)
	return parsed
}

func testProxyConfig(t *testing.T, origin string, listenAddr string) proxyConfig {
	t.Helper()
	return proxyConfig{
		origin:     mustParseURL(t, origin),
		listenAddr: listenAddr,
		socket:     "unix:///run/spire/agent.sock",
		self:       spiffeid.RequireFromString("spiffe://university.ecosystem/frontend"),
		peer:       spiffeid.RequireFromString("spiffe://university.ecosystem/backend"),
	}
}

func reserveFreeLoopbackAddr(t *testing.T) string {
	t.Helper()
	ln, err := (&net.ListenConfig{}).Listen(t.Context(), "tcp", "127.0.0.1:0")
	require.NoError(t, err)
	addr := ln.Addr().String()
	require.NoError(t, ln.Close())
	return addr
}

type fakeWorkloadClient struct {
	fetch  fetchContext
	closed atomic.Bool
}

// WatchX509Context gives one answer and then keeps the stream open.
func (c *fakeWorkloadClient) WatchX509Context(ctx context.Context, watcher workloadapi.X509ContextWatcher) error {
	if answer, err := c.fetch(ctx); err != nil {
		watcher.OnX509ContextWatchError(err)
	} else {
		watcher.OnX509ContextUpdate(answer)
	}
	<-ctx.Done()
	return ctx.Err()
}

func (c *fakeWorkloadClient) Close() error {
	c.closed.Store(true)
	return nil
}

func TestProxyConfig(t *testing.T) {
	t.Run("default environment", func(t *testing.T) {
		cfg, err := readConfig(mapGetenv(proxyEnvironment()))
		require.NoError(t, err)
		require.Equal(t, "127.0.0.1:18000", defaultListenAddress)
		require.NotNil(t, cfg.origin)
		require.Equal(t, "https://backend:8000", cfg.origin.String())
		require.Equal(t, "127.0.0.1:18000", cfg.listenAddr)
		require.Equal(t, "unix:///run/spire/agent.sock", cfg.socket)
		require.Equal(t, spiffeid.RequireFromString("spiffe://university.ecosystem/frontend"), cfg.self)
		require.Equal(t, spiffeid.RequireFromString("spiffe://university.ecosystem/backend"), cfg.peer)
		require.Equal(t, frontendDrainWindow, cfg.drain)
	})

	for _, addr := range []string{"127.0.0.1:18081", "[::1]:18081"} {
		t.Run("valid loopback override "+addr, func(t *testing.T) {
			env := proxyEnvironment()
			env["SSR_PROXY_LISTEN_ADDR"] = addr
			cfg, err := readConfig(mapGetenv(env))
			require.NoError(t, err)
			require.Equal(t, addr, cfg.listenAddr)
		})
	}

	invalidCases := []struct {
		name  string
		key   string
		value string
	}{
		{name: "mtls empty", key: "SSR_MTLS_ENABLED", value: ""},
		{name: "mtls uppercase", key: "SSR_MTLS_ENABLED", value: "TRUE"},
		{name: "mtls false", key: "SSR_MTLS_ENABLED", value: "false"},

		{name: "origin http scheme", key: "SSR_BACKEND_ORIGIN", value: "http://backend:8000"},
		{name: "origin missing host", key: "SSR_BACKEND_ORIGIN", value: "https://"},
		{name: "origin userinfo", key: "SSR_BACKEND_ORIGIN", value: "https://caller@backend"},
		{name: "origin path", key: "SSR_BACKEND_ORIGIN", value: "https://backend/path"},
		{name: "origin query", key: "SSR_BACKEND_ORIGIN", value: "https://backend?query"},
		{name: "origin empty query", key: "SSR_BACKEND_ORIGIN", value: "https://backend?"},
		{name: "origin fragment", key: "SSR_BACKEND_ORIGIN", value: "https://backend#fragment"},
		{name: "origin invalid port", key: "SSR_BACKEND_ORIGIN", value: "https://backend:invalid"},

		{name: "socket empty", key: "SPIFFE_ENDPOINT_SOCKET", value: ""},
		{name: "socket tcp scheme", key: "SPIFFE_ENDPOINT_SOCKET", value: "tcp://agent:8081"},
		{name: "socket remote host", key: "SPIFFE_ENDPOINT_SOCKET", value: "unix://remote/run/agent.sock"},
		{name: "socket root only", key: "SPIFFE_ENDPOINT_SOCKET", value: "unix:///"},
		{name: "socket query", key: "SPIFFE_ENDPOINT_SOCKET", value: "unix:///run/agent.sock?query"},
		{name: "socket bad escape", key: "SPIFFE_ENDPOINT_SOCKET", value: "unix:///%zz"},
		{name: "socket traversal", key: "SPIFFE_ENDPOINT_SOCKET", value: "unix:///run/../agent.sock"},

		{name: "listen wildcard ipv4", key: "SSR_PROXY_LISTEN_ADDR", value: "0.0.0.0:18000"},
		{name: "listen routable ipv4", key: "SSR_PROXY_LISTEN_ADDR", value: "192.0.2.10:18000"},
		{name: "listen wildcard ipv6", key: "SSR_PROXY_LISTEN_ADDR", value: "[::]:18000"},
		{name: "listen domain name", key: "SSR_PROXY_LISTEN_ADDR", value: "example.com:18000"},
		{name: "listen localhost hostname", key: "SSR_PROXY_LISTEN_ADDR", value: "localhost:18000"},
		{name: "listen missing port", key: "SSR_PROXY_LISTEN_ADDR", value: "127.0.0.1"},
		{name: "listen zero port", key: "SSR_PROXY_LISTEN_ADDR", value: "127.0.0.1:0"},
		{name: "listen out of range port", key: "SSR_PROXY_LISTEN_ADDR", value: "127.0.0.1:99999"},
		{name: "listen alpha port", key: "SSR_PROXY_LISTEN_ADDR", value: "127.0.0.1:abc"},

		{name: "trust domain empty", key: "SSR_SPIFFE_TRUST_DOMAIN", value: ""},

		{name: "self id invalid", key: "SSR_SPIFFE_ID", value: "invalid"},
		{name: "self id wrong trust domain", key: "SSR_SPIFFE_ID", value: "spiffe://other.example/frontend"},
		{name: "self id root only", key: "SSR_SPIFFE_ID", value: "spiffe://university.ecosystem"},

		{name: "peer id empty", key: "SSR_BACKEND_SPIFFE_ID", value: ""},
		{name: "peer id wrong trust domain", key: "SSR_BACKEND_SPIFFE_ID", value: "spiffe://other.example/backend"},
		{name: "peer id root only", key: "SSR_BACKEND_SPIFFE_ID", value: "spiffe://university.ecosystem"},
		{name: "peer id matches self", key: "SSR_BACKEND_SPIFFE_ID", value: "spiffe://university.ecosystem/frontend"},
	}

	base := proxyEnvironment()
	for _, tc := range invalidCases {
		t.Run(tc.name, func(t *testing.T) {
			env := maps.Clone(base)
			env[tc.key] = tc.value
			_, err := readConfig(mapGetenv(env))
			require.Error(t, err)
			require.NotContains(t, err.Error(), "not implemented")
		})
	}
}

func TestProxyLocalControlsDoNotDispatch(t *testing.T) {
	cfg := testProxyConfig(t, "https://backend:8000", defaultListenAddress)

	cases := []struct {
		name       string
		method     string
		target     string
		headers    map[string]string
		wantStatus int
	}{
		{
			name:       "CONNECT rejected",
			method:     http.MethodConnect,
			target:     "https://backend:8000",
			wantStatus: http.StatusMethodNotAllowed,
		},
		{
			name:       "TRACE rejected",
			method:     http.MethodTrace,
			target:     "/api/items",
			wantStatus: http.StatusMethodNotAllowed,
		},
		{
			name:       "Upgrade websocket rejected",
			method:     http.MethodGet,
			target:     "/ws",
			headers:    map[string]string{"Upgrade": "websocket"},
			wantStatus: http.StatusMethodNotAllowed,
		},
		{
			name:       "live endpoint succeeds",
			method:     http.MethodGet,
			target:     "/_ssr_proxy/live",
			wantStatus: http.StatusOK,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var fetchCalled atomic.Bool
			fetch := func(context.Context) (*workloadapi.X509Context, error) {
				fetchCalled.Store(true)
				return nil, errors.New("unexpected fetch")
			}

			handler := newProxy(cfg, fetch)
			req := httptest.NewRequestWithContext(t.Context(), tc.method, tc.target, nil)
			for key, value := range tc.headers {
				req.Header.Set(key, value)
			}
			rec := httptest.NewRecorder()
			handler.ServeHTTP(rec, req)

			require.Equal(t, tc.wantStatus, rec.Code)
			require.False(t, fetchCalled.Load())
		})
	}
}

func TestProxyProbe(t *testing.T) {
	t.Run("200 ok", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(http.StatusOK)
		}))
		t.Cleanup(srv.Close)

		require.NoError(t, probe(t.Context(), srv.URL))
	})

	t.Run("503 error", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(http.StatusServiceUnavailable)
		}))
		t.Cleanup(srv.Close)

		err := probe(t.Context(), srv.URL)
		require.Error(t, err)
		require.NotContains(t, err.Error(), "not implemented")
	})

	t.Run("302 redirect not followed", func(t *testing.T) {
		var targetHit atomic.Bool
		target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			targetHit.Store(true)
			w.WriteHeader(http.StatusOK)
		}))
		t.Cleanup(target.Close)

		redirect := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			http.Redirect(w, r, target.URL, http.StatusFound)
		}))
		t.Cleanup(redirect.Close)

		err := probe(t.Context(), redirect.URL)
		require.Error(t, err)
		require.NotContains(t, err.Error(), "not implemented")
		require.False(t, targetHit.Load())
	})

	t.Run("invalid URL error", func(t *testing.T) {
		err := probe(t.Context(), "://bad-url")
		require.Error(t, err)
		require.NotContains(t, err.Error(), "not implemented")
	})

	t.Run("canceled context error", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(http.StatusOK)
		}))
		t.Cleanup(srv.Close)

		ctx, cancel := context.WithCancel(t.Context())
		cancel()

		err := probe(ctx, srv.URL)
		require.Error(t, err)
		require.NotContains(t, err.Error(), "not implemented")
	})
}

func TestProxyServeLifecycle(t *testing.T) {
	t.Run("graceful shutdown on context cancel", func(t *testing.T) {
		ln, err := (&net.ListenConfig{}).Listen(t.Context(), "tcp", "127.0.0.1:0")
		require.NoError(t, err)
		addr := ln.Addr().String()
		t.Cleanup(func() {
			_ = ln.Close()
		})

		handler := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(http.StatusOK)
		})

		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()

		errCh := make(chan error, 1)
		go func() {
			errCh <- serve(ctx, ln, handler, 0, time.Second)
		}()

		deadline := time.Now().Add(2 * time.Second)
		for {
			if probeErr := probe(t.Context(), "http://"+addr+"/_ssr_proxy/live"); probeErr == nil {
				break
			}
			select {
			case serveErr := <-errCh:
				t.Fatalf("serve exited before accepting probe: %v", serveErr)
			default:
			}
			if time.Now().After(deadline) {
				cancel()
				t.Fatalf("timed out waiting for serve on %s", addr)
			}
			time.Sleep(15 * time.Millisecond)
		}

		cancel()
		select {
		case serveErr := <-errCh:
			require.NoError(t, serveErr)
		case <-time.After(2 * time.Second):
			t.Fatal("timed out waiting for serve to shut down")
		}
	})

	t.Run("closed listener returns error", func(t *testing.T) {
		ln, err := (&net.ListenConfig{}).Listen(t.Context(), "tcp", "127.0.0.1:0")
		require.NoError(t, err)
		require.NoError(t, ln.Close())

		serveErr := serve(t.Context(), ln, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(http.StatusOK)
		}), time.Minute, time.Second)
		require.Error(t, serveErr)
		require.NotContains(t, serveErr.Error(), "not implemented")
	})
}

func TestProxyExecuteRejectsInvalidInvocation(t *testing.T) {
	t.Run("unexpected argument", func(t *testing.T) {
		err := execute(t.Context(), []string{"usage"}, mapGetenv(proxyEnvironment()))
		require.Error(t, err)
		require.NotContains(t, err.Error(), "not implemented")
	})

	t.Run("missing SSR_MTLS_ENABLED", func(t *testing.T) {
		env := proxyEnvironment()
		delete(env, "SSR_MTLS_ENABLED")
		err := execute(t.Context(), nil, mapGetenv(env))
		require.Error(t, err)
		require.NotContains(t, err.Error(), "not implemented")
	})

	t.Run("invalid socket error in run", func(t *testing.T) {
		cfg := testProxyConfig(t, "https://backend:8000", reserveFreeLoopbackAddr(t))
		cfg.socket = "tcp://agent:8081"
		err := run(t.Context(), cfg)
		require.Error(t, err)
		require.NotContains(t, err.Error(), "not implemented")
	})

}

func TestProxyRunWithMockWorkloadClientAndStops(t *testing.T) {
	now := time.Now()
	ca := tlsFixtureCA(t, "university.ecosystem", now.Add(-time.Hour), now.Add(time.Hour))
	self := tlsFixtureSVID(t, ca, "spiffe://university.ecosystem/frontend", now.Add(-time.Hour), now.Add(time.Hour))
	validCtx := tlsFixtureContext(self, ca.bundle())

	swapWorkloadClient := func(t *testing.T, fn func(context.Context, string) (workloadClient, error)) {
		t.Helper()
		orig := openWorkloadClient
		openWorkloadClient = fn
		t.Cleanup(func() {
			openWorkloadClient = orig
		})
	}

	t.Run("starts and stops cleanly", func(t *testing.T) {
		original := frontendDrainWindow
		frontendDrainWindow = 0
		t.Cleanup(func() { frontendDrainWindow = original })
		listenAddr := reserveFreeLoopbackAddr(t)
		env := proxyEnvironment()
		env["SSR_PROXY_LISTEN_ADDR"] = listenAddr

		socketCh := make(chan string, 1)
		client := &fakeWorkloadClient{
			fetch: func(context.Context) (*workloadapi.X509Context, error) {
				return validCtx, nil
			},
		}
		swapWorkloadClient(t, func(_ context.Context, socket string) (workloadClient, error) {
			socketCh <- socket
			return client, nil
		})

		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()

		errCh := make(chan error, 1)
		go func() {
			errCh <- execute(ctx, nil, mapGetenv(env))
		}()

		deadline := time.Now().Add(3 * time.Second)
		for {
			if probeErr := probe(t.Context(), "http://"+listenAddr+"/_ssr_proxy/live"); probeErr == nil {
				break
			}
			select {
			case runErr := <-errCh:
				t.Fatalf("execute exited before live probe succeeded: %v", runErr)
			default:
			}
			if time.Now().After(deadline) {
				cancel()
				t.Fatalf("timed out waiting for live probe on %s", listenAddr)
			}
			time.Sleep(15 * time.Millisecond)
		}

		cancel()
		select {
		case runErr := <-errCh:
			require.NoError(t, runErr)
		case <-time.After(3 * time.Second):
			t.Fatal("timed out waiting for execute to exit after cancel")
		}

		select {
		case gotSocket := <-socketCh:
			require.Equal(t, "unix:///run/spire/agent.sock", gotSocket)
		default:
			t.Fatal("openWorkloadClient was not called")
		}
		require.True(t, client.closed.Load())
	})

	t.Run("rejects occupied listener after identity validation", func(t *testing.T) {
		occupied, err := (&net.ListenConfig{}).Listen(t.Context(), "tcp", "127.0.0.1:0")
		require.NoError(t, err)
		t.Cleanup(func() {
			_ = occupied.Close()
		})

		var fetchCalls atomic.Int32
		client := &fakeWorkloadClient{
			fetch: func(context.Context) (*workloadapi.X509Context, error) {
				fetchCalls.Add(1)
				return validCtx, nil
			},
		}
		swapWorkloadClient(t, func(context.Context, string) (workloadClient, error) {
			return client, nil
		})

		cfg := testProxyConfig(t, "https://backend:8000", occupied.Addr().String())
		runErr := run(t.Context(), cfg)
		require.Error(t, runErr)
		require.NotContains(t, runErr.Error(), "not implemented")
		require.GreaterOrEqual(t, fetchCalls.Load(), int32(1))
		require.True(t, client.closed.Load())
	})

	t.Run("rejects openWorkloadClient error", func(t *testing.T) {
		openErr := errors.New("workload api unavailable")
		swapWorkloadClient(t, func(context.Context, string) (workloadClient, error) {
			return nil, openErr
		})

		cfg := testProxyConfig(t, "https://backend:8000", reserveFreeLoopbackAddr(t))
		runErr := run(t.Context(), cfg)
		require.Error(t, runErr)
		require.ErrorIs(t, runErr, openErr)
	})

	// SIGTERM before SPIRE answers is a clean stop, not a failure to report.
	t.Run("stops cleanly when cancelled before an identity arrives", func(t *testing.T) {
		var watchCancelled atomic.Bool
		client := &fakeWorkloadClient{
			fetch: func(ctx context.Context) (*workloadapi.X509Context, error) {
				<-ctx.Done()
				watchCancelled.Store(true)
				return nil, ctx.Err()
			},
		}
		swapWorkloadClient(t, func(context.Context, string) (workloadClient, error) {
			return client, nil
		})

		address := reserveFreeLoopbackAddr(t)
		ctx, cancel := context.WithCancel(t.Context())
		cancel()

		require.NoError(t, run(ctx, testProxyConfig(t, "https://backend:8000", address)))
		require.True(t, watchCancelled.Load(), "close must end the watch")
		require.True(t, client.closed.Load())
		released, err := (&net.ListenConfig{}).Listen(t.Context(), "tcp", address)
		require.NoError(t, err)
		require.NoError(t, released.Close())
	})

	// Not ready would take the static pages down until SPIRE registers the Pod.
	t.Run("serves without a valid identity and fails backend requests", func(t *testing.T) {
		original := frontendDrainWindow
		frontendDrainWindow = 0
		t.Cleanup(func() { frontendDrainWindow = original })
		expired := tlsFixtureSVID(t, ca, "spiffe://university.ecosystem/frontend", now.Add(-2*time.Hour), now.Add(-time.Hour))
		expiredCtx := tlsFixtureContext(expired, ca.bundle())
		client := &fakeWorkloadClient{
			fetch: func(context.Context) (*workloadapi.X509Context, error) {
				return expiredCtx, nil
			},
		}
		swapWorkloadClient(t, func(context.Context, string) (workloadClient, error) {
			return client, nil
		})

		address := reserveFreeLoopbackAddr(t)
		cfg := testProxyConfig(t, "https://backend:8000", address)
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		served := make(chan error, 1)
		go func() { served <- run(ctx, cfg) }()
		require.Eventually(t, func() bool {
			return probe(t.Context(), "http://"+address+"/_ssr_proxy/live") == nil
		}, 3*time.Second, 15*time.Millisecond)

		request, err := http.NewRequestWithContext(t.Context(), http.MethodGet, "http://"+address+"/api/v1/news", nil)
		require.NoError(t, err)
		response, err := http.DefaultClient.Do(request)
		require.NoError(t, err)
		require.NoError(t, response.Body.Close())
		require.Equal(t, http.StatusBadGateway, response.StatusCode)

		cancel()
		require.NoError(t, <-served)
		require.True(t, client.closed.Load())
	})
}

func TestProxyProbeCommandsStayOnLoopback(t *testing.T) {
	require.True(t, strings.HasPrefix(defaultListenAddress, "127.0.0.1:"))

	ln, err := (&net.ListenConfig{}).Listen(t.Context(), "tcp", defaultListenAddress)
	require.NoError(t, err, "default listen address %s must be free for probe command test", defaultListenAddress)

	type recordedRequest struct {
		host       string
		remoteAddr string
		path       string
	}
	var mu sync.Mutex
	var recorded []recordedRequest

	srv := &http.Server{
		ReadHeaderTimeout: 5 * time.Second,
		Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			mu.Lock()
			recorded = append(recorded, recordedRequest{
				host:       r.Host,
				remoteAddr: r.RemoteAddr,
				path:       r.URL.Path,
			})
			mu.Unlock()
			w.WriteHeader(http.StatusOK)
		}),
	}
	done := make(chan struct{})
	go func() {
		defer close(done)
		_ = srv.Serve(ln)
	}()
	t.Cleanup(func() {
		_ = srv.Close()
		<-done
	})

	var readNames []string
	onlyDefaults := func(name string) string {
		readNames = append(readNames, name)
		return ""
	}

	origArgs := os.Args
	origExit := exitProcess
	var exitCodes []int
	exitProcess = func(code int) {
		exitCodes = append(exitCodes, code)
	}
	t.Cleanup(func() {
		os.Args = origArgs
		exitProcess = origExit
	})

	t.Setenv("SSR_PROXY_LISTEN_ADDR", "")
	require.NoError(t, execute(t.Context(), []string{"live"}, onlyDefaults))

	os.Args = []string{"ssr-proxy", "live"}
	main()

	require.Equal(t, []string{"SSR_PROXY_LISTEN_ADDR"}, readNames)
	require.Empty(t, exitCodes)

	mu.Lock()
	defer mu.Unlock()
	require.Len(t, recorded, 2)
	for _, req := range recorded {
		require.Equal(t, defaultListenAddress, req.host)
		require.True(t, strings.HasPrefix(req.remoteAddr, "127.0.0.1:"))
	}
	require.Equal(t, "/_ssr_proxy/live", recorded[0].path)
	require.Equal(t, "/_ssr_proxy/live", recorded[1].path)
}

func TestProxyMainFailure(t *testing.T) {
	origArgs := os.Args
	origExit := exitProcess
	var exitCodes []int
	exitProcess = func(code int) {
		exitCodes = append(exitCodes, code)
	}
	t.Cleanup(func() {
		os.Args = origArgs
		exitProcess = origExit
	})

	os.Args = []string{"ssr-proxy", "invalid"}
	main()

	require.Equal(t, []int{1}, exitCodes)
}

func TestServeShutdownKeepsRunningRequests(t *testing.T) {
	for name, tc := range map[string]struct {
		grace   time.Duration
		release bool
		want    error
	}{
		"request finishes":  {grace: 5 * time.Second, release: true},
		"request overstays": {grace: 50 * time.Millisecond, want: context.DeadlineExceeded},
	} {
		t.Run(name, func(t *testing.T) {
			ln, err := (&net.ListenConfig{}).Listen(t.Context(), "tcp", "127.0.0.1:0")
			require.NoError(t, err)
			started, release := make(chan struct{}), make(chan struct{})
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			served := make(chan error, 1)
			go func() {
				served <- serve(ctx, ln, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
					close(started)
					<-release
					w.WriteHeader(http.StatusNoContent)
				}), 100*time.Millisecond, tc.grace)
			}()
			answered := make(chan int, 1)
			go func() {
				request, _ := http.NewRequestWithContext(t.Context(), http.MethodGet, "http://"+ln.Addr().String(), nil)
				response, requestErr := http.DefaultClient.Do(request)
				if requestErr != nil {
					answered <- 0
					return
				}
				_ = response.Body.Close()
				answered <- response.StatusCode
			}()
			<-started
			cancel()
			if tc.release {
				time.Sleep(200 * time.Millisecond)
				close(release)
				require.NoError(t, <-served)
				require.Equal(t, http.StatusNoContent, <-answered)
				return
			}
			require.ErrorIs(t, <-served, tc.want)
			require.Zero(t, <-answered)
			close(release)
		})
	}
}

func TestServeStopsDrainingWhenTheListenerCloses(t *testing.T) {
	ln, err := (&net.ListenConfig{}).Listen(t.Context(), "tcp", "127.0.0.1:0")
	require.NoError(t, err)
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	served := make(chan error, 1)
	go func() { served <- serve(ctx, ln, http.NotFoundHandler(), time.Minute, time.Second) }()
	time.Sleep(100 * time.Millisecond)
	require.NoError(t, ln.Close())
	require.Error(t, <-served)
}
