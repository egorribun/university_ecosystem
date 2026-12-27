package main

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"errors"
	"io"
	"math/big"
	"net/http"
	"net/http/httptest"
	"net/url"
	"sync/atomic"
	"testing"
	"time"

	"github.com/spiffe/go-spiffe/v2/bundle/x509bundle"
	"github.com/spiffe/go-spiffe/v2/spiffeid"
	"github.com/spiffe/go-spiffe/v2/svid/x509svid"
	"github.com/spiffe/go-spiffe/v2/workloadapi"
	"github.com/stretchr/testify/require"
)

type fixtureCA struct {
	cert *x509.Certificate
	key  *ecdsa.PrivateKey
	td   spiffeid.TrustDomain
}

func (c fixtureCA) bundle() *x509bundle.Bundle {
	return x509bundle.FromX509Authorities(c.td, []*x509.Certificate{c.cert})
}

func (c fixtureCA) pool() *x509.CertPool {
	pool := x509.NewCertPool()
	pool.AddCert(c.cert)
	return pool
}

func randomSerial(t *testing.T) *big.Int {
	t.Helper()
	limit := new(big.Int).Lsh(big.NewInt(1), 128)
	serial, err := rand.Int(rand.Reader, limit)
	require.NoError(t, err)
	return serial
}

func tlsFixtureCA(t *testing.T, trustDomain string, notBefore time.Time, notAfter time.Time) fixtureCA {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	require.NoError(t, err)

	tmpl := &x509.Certificate{
		SerialNumber:          randomSerial(t),
		Subject:               pkix.Name{CommonName: trustDomain},
		NotBefore:             notBefore,
		NotAfter:              notAfter,
		IsCA:                  true,
		BasicConstraintsValid: true,
		KeyUsage:              x509.KeyUsageCertSign | x509.KeyUsageCRLSign,
	}

	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	require.NoError(t, err)
	cert, err := x509.ParseCertificate(der)
	require.NoError(t, err)

	return fixtureCA{
		cert: cert,
		key:  key,
		td:   spiffeid.RequireTrustDomainFromString(trustDomain),
	}
}

func tlsFixtureSVID(t *testing.T, ca fixtureCA, id string, notBefore time.Time, notAfter time.Time) *x509svid.SVID {
	t.Helper()
	spiffeID := spiffeid.RequireFromString(id)
	uri, err := url.Parse(spiffeID.String())
	require.NoError(t, err)

	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	require.NoError(t, err)

	tmpl := &x509.Certificate{
		SerialNumber:          randomSerial(t),
		NotBefore:             notBefore,
		NotAfter:              notAfter,
		URIs:                  []*url.URL{uri},
		KeyUsage:              x509.KeyUsageDigitalSignature,
		ExtKeyUsage:           []x509.ExtKeyUsage{x509.ExtKeyUsageClientAuth, x509.ExtKeyUsageServerAuth},
		BasicConstraintsValid: true,
	}

	der, err := x509.CreateCertificate(rand.Reader, tmpl, ca.cert, &key.PublicKey, ca.key)
	require.NoError(t, err)
	cert, err := x509.ParseCertificate(der)
	require.NoError(t, err)

	return &x509svid.SVID{
		ID:           spiffeID,
		Certificates: []*x509.Certificate{cert},
		PrivateKey:   key,
	}
}

func tlsFixtureContext(svid *x509svid.SVID, bundles ...*x509bundle.Bundle) *workloadapi.X509Context {
	var svids []*x509svid.SVID
	if svid != nil {
		svids = []*x509svid.SVID{svid}
	}
	return &workloadapi.X509Context{
		SVIDs:   svids,
		Bundles: x509bundle.NewSet(bundles...),
	}
}

func tlsFixtureServer(t *testing.T, serverSVID *x509svid.SVID, clientCA fixtureCA, handler http.Handler) *httptest.Server {
	t.Helper()
	srv := httptest.NewUnstartedServer(handler)
	chainDER := make([][]byte, len(serverSVID.Certificates))
	for i, cert := range serverSVID.Certificates {
		chainDER[i] = cert.Raw
	}
	srv.TLS = &tls.Config{
		MinVersion: tls.VersionTLS13,
		ClientAuth: tls.RequireAndVerifyClientCert,
		ClientCAs:  clientCA.pool(),
		Certificates: []tls.Certificate{
			{
				Certificate: chainDER,
				PrivateKey:  serverSVID.PrivateKey,
				Leaf:        serverSVID.Certificates[0],
			},
		},
	}
	srv.StartTLS()
	t.Cleanup(srv.Close)
	return srv
}

func TestProxyTLSIdentityBoundary(t *testing.T) {
	now := time.Now()
	ca := tlsFixtureCA(t, "university.ecosystem", now.Add(-time.Hour), now.Add(time.Hour))
	foreignCA := tlsFixtureCA(t, "university.ecosystem", now.Add(-time.Hour), now.Add(time.Hour))

	validSelf := tlsFixtureSVID(t, ca, "spiffe://university.ecosystem/frontend", now.Add(-time.Hour), now.Add(time.Hour))
	wrongSelf := tlsFixtureSVID(t, ca, "spiffe://university.ecosystem/other", now.Add(-time.Hour), now.Add(time.Hour))
	expiredSelf := tlsFixtureSVID(t, ca, "spiffe://university.ecosystem/frontend", now.Add(-2*time.Hour), now.Add(-time.Hour))

	validPeer := tlsFixtureSVID(t, ca, "spiffe://university.ecosystem/backend", now.Add(-time.Hour), now.Add(time.Hour))
	wrongPeer := tlsFixtureSVID(t, ca, "spiffe://university.ecosystem/other", now.Add(-time.Hour), now.Add(time.Hour))
	untrustedPeer := tlsFixtureSVID(t, foreignCA, "spiffe://university.ecosystem/backend", now.Add(-time.Hour), now.Add(time.Hour))
	expiredPeer := tlsFixtureSVID(t, ca, "spiffe://university.ecosystem/backend", now.Add(-2*time.Hour), now.Add(-time.Hour))

	cases := []struct {
		name       string
		self       *x509svid.SVID
		peer       *x509svid.SVID
		wantStatus int
		wantCalls  int32
	}{
		{
			name:       "authorized",
			self:       validSelf,
			peer:       validPeer,
			wantStatus: http.StatusOK,
			wantCalls:  1,
		},
		{
			name:       "wrong-peer-same-ca",
			self:       validSelf,
			peer:       wrongPeer,
			wantStatus: http.StatusBadGateway,
			wantCalls:  0,
		},
		{
			name:       "untrusted-peer-ca",
			self:       validSelf,
			peer:       untrustedPeer,
			wantStatus: http.StatusBadGateway,
			wantCalls:  0,
		},
		{
			name:       "expired-peer",
			self:       validSelf,
			peer:       expiredPeer,
			wantStatus: http.StatusBadGateway,
			wantCalls:  0,
		},
		{
			name:       "wrong-self",
			self:       wrongSelf,
			peer:       validPeer,
			wantStatus: http.StatusBadGateway,
			wantCalls:  0,
		},
		{
			name:       "expired-self",
			self:       expiredSelf,
			peer:       validPeer,
			wantStatus: http.StatusBadGateway,
			wantCalls:  0,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var backendCalls atomic.Int32
			headerCh := make(chan http.Header, 1)

			backend := tlsFixtureServer(t, tc.peer, ca, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				backendCalls.Add(1)
				headerCh <- r.Header.Clone()
				w.WriteHeader(http.StatusOK)
				_, _ = w.Write([]byte("ok"))
			}))

			cfg := testProxyConfig(t, backend.URL, defaultListenAddress)
			x509Ctx := tlsFixtureContext(tc.self, ca.bundle())
			fetch := func(context.Context) (*workloadapi.X509Context, error) {
				return x509Ctx, nil
			}

			proxySrv := httptest.NewServer(newProxy(cfg, fetch))
			t.Cleanup(proxySrv.Close)

			request, err := http.NewRequestWithContext(t.Context(), http.MethodGet, proxySrv.URL+"/api/check", nil)
			require.NoError(t, err)
			request.Header.Set("Authorization", "Bearer token")
			request.Header.Set("Cookie", "session=abc")
			request.Header.Set("X-Internal-Signature", "forged")
			request.Header.Set("Forwarded", "for=attacker")
			request.Header.Set("X-Forwarded-For", "attacker")
			request.Header.Set("X-Real-IP", "attacker")

			client := &http.Client{Timeout: 5 * time.Second}
			resp, err := client.Do(request)
			require.NoError(t, err)
			defer func() {
				require.NoError(t, resp.Body.Close())
			}()

			body, err := io.ReadAll(resp.Body)
			require.NoError(t, err)
			require.Equal(t, tc.wantStatus, resp.StatusCode)
			require.Equal(t, tc.wantCalls, backendCalls.Load())

			if tc.wantStatus == http.StatusOK {
				require.Equal(t, "ok", string(body))
				received := <-headerCh
				require.Equal(t, "Bearer token", received.Get("Authorization"))
				require.Equal(t, "session=abc", received.Get("Cookie"))
				require.Empty(t, received.Get("X-Internal-Signature"))
				require.Empty(t, received.Get("Forwarded"))
				require.Empty(t, received.Get("X-Forwarded-For"))
				require.Empty(t, received.Get("X-Real-IP"))
			}
		})
	}
}

func TestProxyTLSActiveGenerationCancellation(t *testing.T) {
	now := time.Now()
	ca1 := tlsFixtureCA(t, "university.ecosystem", now.Add(-time.Hour), now.Add(time.Hour))
	ca2 := tlsFixtureCA(t, "university.ecosystem", now.Add(-time.Hour), now.Add(time.Hour))
	self1 := tlsFixtureSVID(t, ca1, "spiffe://university.ecosystem/frontend", now.Add(-time.Hour), now.Add(time.Hour))
	self2 := tlsFixtureSVID(t, ca1, "spiffe://university.ecosystem/frontend", now.Add(-time.Hour), now.Add(time.Hour))
	peer := tlsFixtureSVID(t, ca1, "spiffe://university.ecosystem/backend", now.Add(-time.Hour), now.Add(time.Hour))

	cases := []struct {
		name   string
		mutate func(*atomic.Pointer[workloadapi.X509Context], *atomic.Bool)
	}{
		{
			name: "source-error",
			mutate: func(_ *atomic.Pointer[workloadapi.X509Context], fail *atomic.Bool) {
				fail.Store(true)
			},
		},
		{
			name: "renewed-svid",
			mutate: func(current *atomic.Pointer[workloadapi.X509Context], _ *atomic.Bool) {
				current.Store(tlsFixtureContext(self2, ca1.bundle()))
			},
		},
		{
			name: "replaced-bundle",
			mutate: func(current *atomic.Pointer[workloadapi.X509Context], _ *atomic.Bool) {
				current.Store(tlsFixtureContext(self1, ca2.bundle()))
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			started := make(chan struct{})
			testDone := make(chan struct{})

			backend := tlsFixtureServer(t, peer, ca1, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.WriteHeader(http.StatusOK)
				_, _ = w.Write([]byte("chunk-1"))
				if flusher, ok := w.(http.Flusher); ok {
					flusher.Flush()
				}
				close(started)
				select {
				case <-r.Context().Done():
				case <-testDone:
				case <-time.After(5 * time.Second):
				}
			}))
			t.Cleanup(func() {
				close(testDone)
			})

			var current atomic.Pointer[workloadapi.X509Context]
			var fail atomic.Bool
			current.Store(tlsFixtureContext(self1, ca1.bundle()))

			fetch := func(context.Context) (*workloadapi.X509Context, error) {
				if fail.Load() {
					return nil, errors.New("workload api lost")
				}
				return current.Load(), nil
			}

			cfg := testProxyConfig(t, backend.URL, defaultListenAddress)
			proxySrv := httptest.NewServer(newProxy(cfg, fetch))
			t.Cleanup(proxySrv.Close)

			reqCtx, reqCancel := context.WithTimeout(t.Context(), 5*time.Second)
			defer reqCancel()

			req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, proxySrv.URL+"/stream", nil)
			require.NoError(t, err)

			client := &http.Client{}
			resp, err := client.Do(req)
			require.NoError(t, err)
			defer func() {
				_ = resp.Body.Close()
			}()
			require.Equal(t, http.StatusOK, resp.StatusCode)

			first := make([]byte, len("chunk-1"))
			_, err = io.ReadFull(resp.Body, first)
			require.NoError(t, err)
			require.Equal(t, "chunk-1", string(first))
			<-started

			start := time.Now()
			tc.mutate(&current, &fail)

			readErrCh := make(chan error, 1)
			go func() {
				_, readErr := io.ReadAll(resp.Body)
				readErrCh <- readErr
			}()

			timer := time.NewTimer(2 * time.Second)
			defer timer.Stop()

			select {
			case readErr := <-readErrCh:
				require.Error(t, readErr)
				require.Less(t, time.Since(start), 2*time.Second)
			case <-timer.C:
				reqCancel()
				t.Fatal("active streaming response was not terminated within 2s")
			}
		})
	}
}

// A backend can finish its answer because the proxy is closing the connection:
// that end must not reach the client as a complete answer.
func TestProxyTLSAnswerEndingAfterTheRequestWasGivenUpIsNotComplete(t *testing.T) {
	now := time.Now()
	ca := tlsFixtureCA(t, "university.ecosystem", now.Add(-time.Hour), now.Add(time.Hour))
	self := tlsFixtureSVID(t, ca, "spiffe://university.ecosystem/frontend", now.Add(-time.Hour), now.Add(time.Hour))
	peer := tlsFixtureSVID(t, ca, "spiffe://university.ecosystem/backend", now.Add(-time.Hour), now.Add(time.Hour))
	backend := tlsFixtureServer(t, peer, ca, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		// A declared trailer makes the answer chunked and sends it in one piece,
		// so its end has arrived before the request is given up.
		w.Header().Set("Trailer", "X-End")
		_, _ = w.Write([]byte("chunk-1"))
	}))
	x509Ctx := tlsFixtureContext(self, ca.bundle())
	transport := liveTransport{
		cfg: testProxyConfig(t, backend.URL, defaultListenAddress),
		fetch: func(context.Context) (*workloadapi.X509Context, error) {
			return x509Ctx, nil
		},
	}
	reqCtx, giveUp := context.WithCancel(t.Context())
	defer giveUp()
	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, backend.URL+"/stream", nil)
	require.NoError(t, err)
	resp, err := transport.RoundTrip(req)
	require.NoError(t, err)
	defer func() {
		require.NoError(t, resp.Body.Close())
	}()

	giveUp()
	body, err := io.ReadAll(resp.Body)

	require.ErrorIs(t, err, io.ErrUnexpectedEOF)
	require.ErrorIs(t, err, context.Canceled)
	require.Equal(t, "chunk-1", string(body))
}

func TestProxyTLSPeerExpiryBeforeHeaders(t *testing.T) {
	now := time.Now()
	ca := tlsFixtureCA(t, "university.ecosystem", now.Add(-time.Hour), now.Add(time.Hour))
	self := tlsFixtureSVID(t, ca, "spiffe://university.ecosystem/frontend", now.Add(-time.Hour), now.Add(time.Hour))
	peer := tlsFixtureSVID(t, ca, "spiffe://university.ecosystem/backend", now.Add(-time.Minute), now.Add(3*time.Second))

	started := make(chan struct{})
	backendCanceled := make(chan struct{})
	testDone := make(chan struct{})

	backend := tlsFixtureServer(t, peer, ca, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		close(started)
		select {
		case <-r.Context().Done():
			close(backendCanceled)
		case <-testDone:
		case <-time.After(6 * time.Second):
			w.WriteHeader(http.StatusOK)
		}
	}))
	t.Cleanup(func() {
		close(testDone)
	})

	cfg := testProxyConfig(t, backend.URL, defaultListenAddress)
	x509Ctx := tlsFixtureContext(self, ca.bundle())
	transport := liveTransport{
		cfg: cfg,
		fetch: func(context.Context) (*workloadapi.X509Context, error) {
			return x509Ctx, nil
		},
	}

	reqCtx, reqCancel := context.WithTimeout(t.Context(), 6*time.Second)
	defer reqCancel()

	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, backend.URL+"/slow", nil)
	require.NoError(t, err)

	start := time.Now()
	resp, err := transport.RoundTrip(req)
	if resp != nil {
		_ = resp.Body.Close()
	}

	require.Error(t, err)
	require.NotContains(t, err.Error(), "not implemented")
	require.Less(t, time.Since(start), 5*time.Second)

	select {
	case <-started:
	default:
		t.Fatal("expected backend handler to start before peer certificate expired")
	}

	select {
	case <-backendCanceled:
	case <-time.After(time.Second):
		t.Fatal("expected backend request context to be canceled on peer expiry")
	}
}
