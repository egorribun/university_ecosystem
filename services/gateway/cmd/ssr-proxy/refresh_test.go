package main

import (
	"bytes"
	"context"
	"errors"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"

	"github.com/spiffe/go-spiffe/v2/svid/x509svid"
	"github.com/spiffe/go-spiffe/v2/workloadapi"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func refreshFixture(t *testing.T) (proxyConfig, *workloadapi.X509Context, [32]byte) {
	t.Helper()
	now := time.Now()
	ca := tlsFixtureCA(t, "university.ecosystem", now.Add(-time.Hour), now.Add(time.Hour))
	self := tlsFixtureSVID(t, ca, "spiffe://university.ecosystem/frontend", now.Add(-time.Hour), now.Add(time.Hour))
	cfg := testProxyConfig(t, "https://backend.invalid", defaultListenAddress)
	return cfg, tlsFixtureContext(self, ca.bundle()), generationFingerprint(self, ca.bundle())
}

// One slow or failed refresh says nothing about the identity, so it must not
// cut a request that is being served.
func TestGenerationWatchSurvivesOneSlowRefresh(t *testing.T) {
	cfg, x509Ctx, fingerprint := refreshFixture(t)
	var calls atomic.Int32
	fetch := func(ctx context.Context) (*workloadapi.X509Context, error) {
		if calls.Add(1) == 1 {
			select {
			case <-ctx.Done():
				return nil, ctx.Err()
			case <-time.After(400 * time.Millisecond):
			}
		}
		return x509Ctx, nil
	}

	ctx, stop := watchGeneration(t.Context(), cfg, fetch, fingerprint)
	defer stop()

	require.Eventually(t, func() bool { return calls.Load() >= 3 }, 3*time.Second, 10*time.Millisecond)
	assert.NoError(t, ctx.Err())
}

func TestGenerationWatchCountsOnlyConsecutiveFailures(t *testing.T) {
	cfg, x509Ctx, fingerprint := refreshFixture(t)
	var calls atomic.Int32
	fetch := func(context.Context) (*workloadapi.X509Context, error) {
		if calls.Add(1)%int32(maxRefreshFailures) != 0 {
			return nil, errors.New("workload api busy")
		}
		return x509Ctx, nil
	}

	ctx, stop := watchGeneration(t.Context(), cfg, fetch, fingerprint)
	defer stop()

	require.Eventually(t, func() bool {
		return calls.Load() >= int32(2*maxRefreshFailures+1)
	}, 4*time.Second, 10*time.Millisecond)
	assert.NoError(t, ctx.Err())
}

func TestGenerationWatchCancelsWhenRefreshKeepsFailing(t *testing.T) {
	cfg, _, fingerprint := refreshFixture(t)
	lost := errors.New("workload api lost")
	fetch := func(context.Context) (*workloadapi.X509Context, error) { return nil, lost }

	ctx, stop := watchGeneration(t.Context(), cfg, fetch, fingerprint)
	defer stop()

	select {
	case <-ctx.Done():
		assert.ErrorIs(t, context.Cause(ctx), lost)
	case <-time.After(3 * time.Second):
		t.Fatal("a lost workload API did not cancel the request")
	}
}

// Material that arrives but does not verify is a definite answer: no grace.
func TestGenerationWatchCancelsAtOnceOnInvalidMaterial(t *testing.T) {
	cfg, _, fingerprint := refreshFixture(t)
	var calls atomic.Int32
	fetch := func(context.Context) (*workloadapi.X509Context, error) {
		calls.Add(1)
		return &workloadapi.X509Context{}, nil
	}

	ctx, stop := watchGeneration(t.Context(), cfg, fetch, fingerprint)
	defer stop()

	select {
	case <-ctx.Done():
		assert.Equal(t, int32(1), calls.Load())
	case <-time.After(3 * time.Second):
		t.Fatal("invalid material did not cancel the request")
	}
}

func TestProxyLogsTheCauseOfABadGateway(t *testing.T) {
	var logs bytes.Buffer
	previous := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&logs, nil)))
	t.Cleanup(func() { slog.SetDefault(previous) })

	cfg := testProxyConfig(t, "https://backend.invalid", defaultListenAddress)
	handler := newProxy(cfg, func(context.Context) (*workloadapi.X509Context, error) {
		return nil, errors.New("workload-api-marker")
	})

	recorder := httptest.NewRecorder()
	request := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/api/v1/x?token=query-marker", nil)
	handler.ServeHTTP(recorder, request)

	require.Equal(t, http.StatusBadGateway, recorder.Code)
	assert.Contains(t, logs.String(), "workload-api-marker")
	assert.NotContains(t, logs.String(), "query-marker")
	assert.NotContains(t, recorder.Body.String(), "workload-api-marker")
}

func TestLiveProbeFollowsTheListenAddress(t *testing.T) {
	var path atomic.Value
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		path.Store(r.URL.Path)
		w.WriteHeader(http.StatusOK)
	}))
	t.Cleanup(server.Close)
	env := map[string]string{"SSR_PROXY_LISTEN_ADDR": server.Listener.Addr().String()}

	require.NoError(t, execute(t.Context(), []string{"live"}, mapGetenv(env)))
	assert.Equal(t, livePath, path.Load())

	env["SSR_PROXY_LISTEN_ADDR"] = "192.0.2.1:18000"
	assert.ErrorContains(t, execute(t.Context(), []string{"live"}, mapGetenv(env)), "loopback")
}

// The backend's health is not the proxy's: a backend outage must not be able to
// restart or unready the frontend pod through a probe of this binary.
func TestNoProbeCommandReachesTheBackend(t *testing.T) {
	assert.ErrorContains(t, execute(t.Context(), []string{"probe"}, mapGetenv(nil)), "usage")
}

// The 502 log names why the watcher ended a request that had no answer yet.
func TestProxyLogsWhyTheWatcherEndedARequest(t *testing.T) {
	var logs bytes.Buffer
	previous := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&logs, nil)))
	t.Cleanup(func() { slog.SetDefault(previous) })

	now := time.Now()
	ca := tlsFixtureCA(t, "university.ecosystem", now.Add(-time.Hour), now.Add(time.Hour))
	self := tlsFixtureSVID(t, ca, "spiffe://university.ecosystem/frontend", now.Add(-time.Hour), now.Add(time.Hour))
	renewed := tlsFixtureSVID(t, ca, "spiffe://university.ecosystem/frontend", now.Add(-time.Hour), now.Add(time.Hour))
	peer := tlsFixtureSVID(t, ca, "spiffe://university.ecosystem/backend", now.Add(-time.Hour), now.Add(time.Hour))

	var current atomic.Pointer[workloadapi.X509Context]
	current.Store(tlsFixtureContext(self, ca.bundle()))
	release := make(chan struct{})
	backend := tlsFixtureServer(t, peer, ca, http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		current.Store(tlsFixtureContext(renewed, ca.bundle()))
		select {
		case <-r.Context().Done():
		case <-release:
		}
	}))
	t.Cleanup(func() { close(release) })

	handler := newProxy(testProxyConfig(t, backend.URL, defaultListenAddress),
		func(context.Context) (*workloadapi.X509Context, error) { return current.Load(), nil })
	recorder := httptest.NewRecorder()
	handler.ServeHTTP(recorder, httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/slow", nil))

	require.Equal(t, http.StatusBadGateway, recorder.Code)
	assert.Contains(t, logs.String(), "was replaced")
}

func TestProxyGuardsOfMissingInputs(t *testing.T) {
	_, err := checkedIdentity{}.GetX509SVID()
	assert.ErrorContains(t, err, "source is required")
	_, err = checkedIdentity{source: stubSVIDSource{}}.GetX509SVID()
	assert.ErrorContains(t, err, "SPIFFE ID is required")

	now := time.Now()
	ca := tlsFixtureCA(t, "university.ecosystem", now.Add(-time.Hour), now.Add(time.Hour))
	self := tlsFixtureSVID(t, ca, "spiffe://university.ecosystem/frontend", now.Add(-time.Hour), now.Add(time.Hour))
	other := tlsFixtureSVID(t, ca, "spiffe://university.ecosystem/other", now.Add(-time.Hour), now.Add(time.Hour))
	forged := &x509svid.SVID{ID: self.ID, Certificates: other.Certificates, PrivateKey: other.PrivateKey}
	_, err = checkedIdentity{source: stubSVIDSource{svid: forged}, id: self.ID}.GetX509SVID()
	assert.ErrorContains(t, err, "leaf certificate SPIFFE ID")

	_, err = parseOrigin("https://backend:0")
	assert.ErrorContains(t, err, "port is invalid")
	_, err = readConfig(nil)
	assert.ErrorContains(t, err, "environment reader")
	_, _, _, err = snapshot(t.Context(), proxyConfig{}, nil)
	assert.ErrorContains(t, err, "fetch function")
}

func TestOpenWorkloadClientConnectsLazily(t *testing.T) {
	client, err := openWorkloadClient(t.Context(), "tcp://127.0.0.1:1")
	require.NoError(t, err)
	assert.NoError(t, client.Close())

	_, err = openWorkloadClient(t.Context(), "http://not-a-workload-api")
	assert.Error(t, err)
}

func TestRunListenAddressForms(t *testing.T) {
	_, x509Ctx, _ := refreshFixture(t)
	original := openWorkloadClient
	openWorkloadClient = func(context.Context, string) (workloadClient, error) {
		return &fakeWorkloadClient{fetch: func(context.Context) (*workloadapi.X509Context, error) {
			return x509Ctx, nil
		}}, nil
	}
	t.Cleanup(func() { openWorkloadClient = original })

	cfg := testProxyConfig(t, "https://backend.invalid", "192.0.2.1:18000")
	assert.ErrorContains(t, run(t.Context(), cfg), "loopback")

	// A cancelled context stops the server as soon as it has its listener.
	for _, address := range []string{"", "[::1]:18009"} {
		ctx, cancel := context.WithTimeout(t.Context(), 200*time.Millisecond)
		cfg = testProxyConfig(t, "https://backend.invalid", address)
		cfg.listenAddr = address
		assert.NoError(t, run(ctx, cfg), address)
		cancel()
	}
}
