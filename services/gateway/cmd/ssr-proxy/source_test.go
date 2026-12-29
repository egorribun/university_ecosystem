package main

import (
	"context"
	"crypto/x509"
	"errors"
	"net"
	"net/http"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/spiffe/go-spiffe/v2/proto/spiffe/workload"
	"github.com/spiffe/go-spiffe/v2/svid/x509svid"
	"github.com/spiffe/go-spiffe/v2/workloadapi"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

// fakeAgent is a Workload API that counts its X.509 streams. Like the SPIRE
// agent it keeps a stream open and sends every later change down it.
type fakeAgent struct {
	workload.UnimplementedSpiffeWorkloadAPIServer
	opened atomic.Int32
	active atomic.Int32

	mu      sync.Mutex
	answer  *workload.X509SVIDResponse
	failure error
	changed chan struct{}
}

func (a *fakeAgent) publish(answer *workload.X509SVIDResponse, failure error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.answer, a.failure = answer, failure
	close(a.changed)
	a.changed = make(chan struct{})
}

func (a *fakeAgent) FetchX509SVID(_ *workload.X509SVIDRequest, stream workload.SpiffeWorkloadAPI_FetchX509SVIDServer) error {
	a.opened.Add(1)
	a.active.Add(1)
	defer a.active.Add(-1)
	for {
		a.mu.Lock()
		answer, failure, changed := a.answer, a.failure, a.changed
		a.mu.Unlock()
		if failure != nil {
			return failure
		}
		if err := stream.Send(answer); err != nil {
			return err
		}
		select {
		case <-changed:
		case <-stream.Context().Done():
			return nil
		}
	}
}

func agentAnswer(t *testing.T, svid *x509svid.SVID, ca fixtureCA) *workload.X509SVIDResponse {
	t.Helper()
	key, err := x509.MarshalPKCS8PrivateKey(svid.PrivateKey)
	require.NoError(t, err)
	return &workload.X509SVIDResponse{Svids: []*workload.X509SVID{{
		SpiffeId:    svid.ID.String(),
		X509Svid:    svid.Certificates[0].Raw,
		X509SvidKey: key,
		Bundle:      ca.cert.Raw,
	}}}
}

// useAgentAt points the real Workload API client at a loopback address, so that
// the same test runs where go-spiffe has no unix socket support.
func useAgentAt(t *testing.T, address string) {
	t.Helper()
	original := openWorkloadClient
	openWorkloadClient = func(ctx context.Context, _ string) (workloadClient, error) {
		return original(ctx, "tcp://"+address)
	}
	t.Cleanup(func() { openWorkloadClient = original })
}

func startProxy(t *testing.T, cfg proxyConfig) (stop func()) {
	t.Helper()
	original := frontendDrainWindow
	frontendDrainWindow = 0
	t.Cleanup(func() { frontendDrainWindow = original })
	ctx, cancel := context.WithCancel(t.Context())
	served := make(chan error, 1)
	go func() { served <- run(ctx, cfg) }()
	stop = sync.OnceFunc(func() {
		cancel()
		select {
		case err := <-served:
			assert.NoError(t, err)
		case <-time.After(10 * time.Second):
			t.Error("the proxy did not stop")
		}
	})
	t.Cleanup(stop)
	require.Eventually(t, func() bool {
		return probe(t.Context(), "http://"+cfg.listenAddr+livePath) == nil
	}, 10*time.Second, 10*time.Millisecond)
	return stop
}

func proxyStatus(t *testing.T, cfg proxyConfig) int {
	t.Helper()
	request, err := http.NewRequestWithContext(t.Context(), http.MethodGet, "http://"+cfg.listenAddr+"/api/v1/news", nil)
	require.NoError(t, err)
	// A spare connection that never carries a request would hold up the shutdown.
	request.Close = true
	response, err := http.DefaultClient.Do(request)
	require.NoError(t, err)
	if response == nil {
		t.Fatal("the proxy returned no response")
	}
	require.NoError(t, response.Body.Close())
	return response.StatusCode
}

func TestProxyKeepsOneWorkloadStream(t *testing.T) {
	now := time.Now()
	ca := tlsFixtureCA(t, "university.ecosystem", now.Add(-time.Hour), now.Add(time.Hour))
	issue := func(path string) *x509svid.SVID {
		return tlsFixtureSVID(t, ca, "spiffe://university.ecosystem/"+path, now.Add(-time.Hour), now.Add(time.Hour))
	}
	first, rotated := issue("frontend"), issue("frontend")

	var clientSerial atomic.Value
	backend := tlsFixtureServer(t, issue("backend"), ca, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		clientSerial.Store(r.TLS.PeerCertificates[0].SerialNumber.String())
		w.WriteHeader(http.StatusOK)
	}))

	agent := &fakeAgent{answer: agentAnswer(t, first, ca), changed: make(chan struct{})}
	listener, err := (&net.ListenConfig{}).Listen(t.Context(), "tcp", "127.0.0.1:0")
	require.NoError(t, err)
	server := grpc.NewServer()
	workload.RegisterSpiffeWorkloadAPIServer(server, agent)
	go func() { _ = server.Serve(listener) }()
	t.Cleanup(server.Stop)
	useAgentAt(t, listener.Addr().String())

	cfg := testProxyConfig(t, backend.URL, reserveFreeLoopbackAddr(t))
	stop := startProxy(t, cfg)

	for range 5 {
		require.Equal(t, http.StatusOK, proxyStatus(t, cfg))
	}
	assert.Equal(t, first.Certificates[0].SerialNumber.String(), clientSerial.Load())
	assert.Equal(t, int32(1), agent.opened.Load(), "requests must share one stream")

	// A rotation arrives on the open stream.
	agent.publish(agentAnswer(t, rotated, ca), nil)
	require.Eventually(t, func() bool {
		return proxyStatus(t, cfg) == http.StatusOK &&
			clientSerial.Load() == rotated.Certificates[0].SerialNumber.String()
	}, 10*time.Second, 20*time.Millisecond)
	assert.Equal(t, int32(1), agent.opened.Load(), "a rotation must not open a stream")

	// A lost agent invalidates the identity; the stream comes back with it.
	agent.publish(nil, status.Error(codes.Unavailable, "agent is restarting"))
	require.Eventually(t, func() bool {
		return proxyStatus(t, cfg) == http.StatusBadGateway
	}, 10*time.Second, 20*time.Millisecond)
	agent.publish(agentAnswer(t, rotated, ca), nil)
	require.Eventually(t, func() bool {
		return proxyStatus(t, cfg) == http.StatusOK
	}, 10*time.Second, 20*time.Millisecond)

	// go-spiffe gives a watch up on this code; the proxy starts a new one.
	agent.publish(nil, status.Error(codes.Canceled, "stream reset"))
	require.Eventually(t, func() bool {
		return proxyStatus(t, cfg) == http.StatusBadGateway
	}, 10*time.Second, 20*time.Millisecond)
	agent.publish(agentAnswer(t, rotated, ca), nil)
	require.Eventually(t, func() bool {
		return proxyStatus(t, cfg) == http.StatusOK
	}, 10*time.Second, 20*time.Millisecond)

	stop()
	require.Eventually(t, func() bool { return agent.active.Load() == 0 }, 10*time.Second, 10*time.Millisecond)
}

func TestProxyStartsWithoutAWorkloadAPI(t *testing.T) {
	useAgentAt(t, reserveFreeLoopbackAddr(t))
	cfg := testProxyConfig(t, "https://backend.invalid", reserveFreeLoopbackAddr(t))
	stop := startProxy(t, cfg)

	assert.Equal(t, http.StatusBadGateway, proxyStatus(t, cfg))
	stop()
}

// A request that arrives before the first answer waits for it, but not for longer
// than its own context.
func TestIdentitySourceWaitsForTheFirstAnswer(t *testing.T) {
	answer := &workloadapi.X509Context{}
	release := make(chan struct{})
	source := watchIdentity(t.Context(), &fakeWorkloadClient{
		fetch: func(context.Context) (*workloadapi.X509Context, error) {
			<-release
			return answer, nil
		},
	})
	t.Cleanup(source.close)

	cancelled, cancel := context.WithCancel(t.Context())
	cancel()
	_, err := source.fetch(cancelled)
	require.ErrorIs(t, err, context.Canceled)

	close(release)
	got, err := source.fetch(t.Context())
	require.NoError(t, err)
	assert.Same(t, answer, got)
}

type refusingClient struct{ refusal error }

func (c refusingClient) WatchX509Context(context.Context, workloadapi.X509ContextWatcher) error {
	return c.refusal
}

func (refusingClient) Close() error { return nil }

func TestIdentitySourceReportsAWatchThatEnded(t *testing.T) {
	refusal := errors.New("watch refused")
	source := watchIdentity(t.Context(), refusingClient{refusal: refusal})
	t.Cleanup(source.close)

	_, err := source.fetch(t.Context())
	require.ErrorIs(t, err, refusal)
}

func TestWatchRetryIsBounded(t *testing.T) {
	backoff := watchRetry{}.NewBackoff()
	var delays []time.Duration
	for range 6 {
		delays = append(delays, backoff.Next())
	}
	assert.Equal(t, []time.Duration{
		100 * time.Millisecond, 200 * time.Millisecond, 400 * time.Millisecond,
		800 * time.Millisecond, time.Second, time.Second,
	}, delays)
	backoff.Reset()
	assert.Equal(t, firstWatchRetry, backoff.Next())
}

// gRPC's own delay between connection attempts grows to two minutes, which would
// decide how long the proxy stays without an identity after an agent outage.
func TestProxyKeepsDiallingAnAbsentWorkloadAPI(t *testing.T) {
	listener, err := (&net.ListenConfig{}).Listen(t.Context(), "tcp", "127.0.0.1:0")
	require.NoError(t, err)
	t.Cleanup(func() { _ = listener.Close() })
	var attempts atomic.Int32
	go func() {
		for {
			connection, err := listener.Accept()
			if err != nil {
				return
			}
			attempts.Add(1)
			_ = connection.Close()
		}
	}()
	client, err := openWorkloadClient(t.Context(), "tcp://"+listener.Addr().String())
	require.NoError(t, err)
	source := watchIdentity(t.Context(), client)
	t.Cleanup(func() {
		source.close()
		assert.NoError(t, client.Close())
	})

	// The default delays reach this count only after several minutes.
	require.Eventually(t, func() bool { return attempts.Load() >= 12 }, 30*time.Second, 50*time.Millisecond)
}
