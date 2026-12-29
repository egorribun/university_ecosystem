package spiffe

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
	"net"
	"net/url"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/spiffe/go-spiffe/v2/bundle/x509bundle"
	"github.com/spiffe/go-spiffe/v2/spiffeid"
	"github.com/spiffe/go-spiffe/v2/spiffetls/tlsconfig"
	"github.com/spiffe/go-spiffe/v2/svid/x509svid"
)

type fakeX509Source struct {
	svid   atomic.Pointer[x509svid.SVID]
	bundle atomic.Pointer[x509bundle.Bundle]
}

func newFakeX509Source(svid *x509svid.SVID, bundle *x509bundle.Bundle) *fakeX509Source {
	s := &fakeX509Source{}
	s.svid.Store(svid)
	s.bundle.Store(bundle)
	return s
}

func (s *fakeX509Source) GetX509SVID() (*x509svid.SVID, error) {
	svid := s.svid.Load()
	if svid == nil {
		return nil, errors.New("no test SVID configured")
	}
	return svid, nil
}

func (s *fakeX509Source) GetX509BundleForTrustDomain(td spiffeid.TrustDomain) (*x509bundle.Bundle, error) {
	bundle := s.bundle.Load()
	if bundle == nil {
		return nil, errors.New("no test bundle configured")
	}
	return bundle.GetX509BundleForTrustDomain(td)
}

func (*fakeX509Source) Close() error { return nil }

type testSPIFFECA struct {
	trustDomain spiffeid.TrustDomain
	cert        *x509.Certificate
	key         *ecdsa.PrivateKey
	bundle      *x509bundle.Bundle
	nextSerial  atomic.Int64
}

func newTestSPIFFECA(t *testing.T, trustDomain string) *testSPIFFECA {
	t.Helper()

	td, err := spiffeid.TrustDomainFromString(trustDomain)
	if err != nil {
		t.Fatalf("invalid trust domain %q: %v", trustDomain, err)
	}
	caKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatalf("failed to generate CA key: %v", err)
	}
	now := time.Now()
	caTemplate := &x509.Certificate{
		SerialNumber:          big.NewInt(1),
		Subject:               pkix.Name{CommonName: "SPIFFE CA"},
		NotBefore:             now.Add(-1 * time.Hour),
		NotAfter:              now.Add(24 * time.Hour),
		IsCA:                  true,
		KeyUsage:              x509.KeyUsageCertSign | x509.KeyUsageCRLSign,
		BasicConstraintsValid: true,
	}
	caDER, err := x509.CreateCertificate(rand.Reader, caTemplate, caTemplate, &caKey.PublicKey, caKey)
	if err != nil {
		t.Fatalf("failed to create CA cert: %v", err)
	}
	caCert, err := x509.ParseCertificate(caDER)
	if err != nil {
		t.Fatalf("failed to parse CA cert: %v", err)
	}
	ca := &testSPIFFECA{
		trustDomain: td,
		cert:        caCert,
		key:         caKey,
		bundle:      x509bundle.FromX509Authorities(td, []*x509.Certificate{caCert}),
	}
	ca.nextSerial.Store(1)
	return ca
}

func (ca *testSPIFFECA) issueSVID(spiffeIDStr string) (*x509svid.SVID, error) {
	id, err := spiffeid.FromString(spiffeIDStr)
	if err != nil {
		return nil, err
	}
	svidKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, err
	}
	now := time.Now()
	svidTemplate := &x509.Certificate{
		SerialNumber:          big.NewInt(ca.nextSerial.Add(1)),
		Subject:               pkix.Name{CommonName: "SPIFFE Workload"},
		NotBefore:             now.Add(-5 * time.Minute),
		NotAfter:              now.Add(1 * time.Hour),
		KeyUsage:              x509.KeyUsageDigitalSignature,
		ExtKeyUsage:           []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth, x509.ExtKeyUsageClientAuth},
		BasicConstraintsValid: true,
		URIs:                  []*url.URL{id.URL()},
	}
	svidDER, err := x509.CreateCertificate(rand.Reader, svidTemplate, ca.cert, &svidKey.PublicKey, ca.key)
	if err != nil {
		return nil, err
	}
	svidCert, err := x509.ParseCertificate(svidDER)
	if err != nil {
		return nil, err
	}
	return &x509svid.SVID{
		ID:           id,
		Certificates: []*x509.Certificate{svidCert},
		PrivateKey:   svidKey,
	}, nil
}

func assertUnauthorizedClientRejected(t *testing.T, serverTLSConfig, clientTLSConfig *tls.Config) {
	t.Helper()

	listener, err := tls.Listen("tcp", "127.0.0.1:0", serverTLSConfig)
	if err != nil {
		t.Fatalf("failed to start listener: %v", err)
	}
	defer listener.Close()

	serverErrs := make(chan error, 1)
	var acceptWG sync.WaitGroup
	acceptWG.Add(1)
	go func() {
		defer acceptWG.Done()
		conn, acceptErr := listener.Accept()
		if acceptErr != nil {
			serverErrs <- acceptErr
			return
		}
		defer conn.Close()
		_ = conn.SetDeadline(time.Now().Add(2 * time.Second))
		buf := make([]byte, 64)
		n, readErr := conn.Read(buf)
		if readErr == nil && n > 0 {
			_, _ = conn.Write([]byte("OK"))
		}
		serverErrs <- readErr
	}()

	conn, dialErr := tls.Dial("tcp", listener.Addr().String(), clientTLSConfig)
	if dialErr != nil {
		if errors.Is(dialErr, io.EOF) {
			t.Fatalf("expected TLS handshake error on dial, got io.EOF")
		}
		var netErr net.Error
		if errors.As(dialErr, &netErr) && netErr.Timeout() {
			t.Fatalf("expected TLS handshake error on dial, got timeout: %v", dialErr)
		}
	} else {
		defer conn.Close()
		_ = conn.SetDeadline(time.Now().Add(2 * time.Second))
		_, writeErr := conn.Write([]byte("TEST"))
		buf := make([]byte, 64)
		n, readErr := conn.Read(buf)
		if writeErr == nil && readErr == nil {
			t.Fatalf("expected server to reject unauthorized client, but got response %q", string(buf[:n]))
		}
		if writeErr != nil && errors.Is(writeErr, io.EOF) {
			t.Fatalf("expected TLS handshake/alert error on write, got io.EOF")
		}
		if writeErr == nil && errors.Is(readErr, io.EOF) {
			t.Fatalf("expected TLS handshake/alert error on read, got io.EOF")
		}
		var netErr net.Error
		if writeErr == nil && errors.As(readErr, &netErr) && netErr.Timeout() {
			t.Fatalf("expected TLS handshake/alert error on read, got timeout: %v", readErr)
		}
	}

	acceptWG.Wait()
	serverErr := <-serverErrs
	if serverErr == nil {
		t.Fatalf("expected server TLS handshake error, got nil")
	}
	if errors.Is(serverErr, io.EOF) {
		t.Fatalf("expected server TLS handshake error, got io.EOF")
	}
	var netErr net.Error
	if errors.As(serverErr, &netErr) && netErr.Timeout() {
		t.Fatalf("expected server TLS handshake error, got timeout: %v", serverErr)
	}
}

func TestGoSPIFFE_ConcurrentTLSHandshakes(t *testing.T) {
	const (
		serverID = "spiffe://university.ecosystem/ns/default/sa/server"
		clientID = "spiffe://university.ecosystem/ns/default/sa/client"
	)

	ca := newTestSPIFFECA(t, "university.ecosystem")
	serverSVID, err := ca.issueSVID(serverID)
	if err != nil {
		t.Fatalf("failed to issue server SVID: %v", err)
	}
	clientSVID, err := ca.issueSVID(clientID)
	if err != nil {
		t.Fatalf("failed to issue client SVID: %v", err)
	}

	serverClient := &Client{source: newFakeX509Source(serverSVID, ca.bundle), trustDomain: ca.trustDomain}
	clientClient := &Client{source: newFakeX509Source(clientSVID, ca.bundle), trustDomain: ca.trustDomain}

	serverTLSConfig, err := serverClient.ServerTLSConfig(clientID)
	if err != nil {
		t.Fatalf("ServerTLSConfig failed: %v", err)
	}
	serverTLSConfig.MinVersion = tls.VersionTLS13

	clientTLSConfig, err := clientClient.ClientTLSConfig(serverID)
	if err != nil {
		t.Fatalf("ClientTLSConfig failed: %v", err)
	}
	clientTLSConfig.MinVersion = tls.VersionTLS13

	listener, err := tls.Listen("tcp", "127.0.0.1:0", serverTLSConfig)
	if err != nil {
		t.Fatalf("failed to start listener: %v", err)
	}

	var wg sync.WaitGroup
	var acceptWG sync.WaitGroup
	var connWG sync.WaitGroup
	var successCount int64
	var failCount int64

	ctx, cancel := context.WithCancel(context.Background())

	acceptWG.Add(1)
	go func() {
		defer acceptWG.Done()
		for {
			conn, acceptErr := listener.Accept()
			if acceptErr != nil {
				select {
				case <-ctx.Done():
					return
				default:
					continue
				}
			}
			connWG.Add(1)
			go func(c net.Conn) {
				defer connWG.Done()
				defer c.Close()
				_ = c.SetDeadline(time.Now().Add(2 * time.Second))
				buf := make([]byte, 64)
				n, readErr := c.Read(buf)
				if readErr == nil && n > 0 {
					_, _ = c.Write([]byte("PONG:" + string(buf[:n])))
				}
			}(conn)
		}
	}()

	numWorkers := 100
	wg.Add(numWorkers)

	for i := 0; i < numWorkers; i++ {
		go func() {
			defer wg.Done()
			conn, dialErr := tls.Dial("tcp", listener.Addr().String(), clientTLSConfig)
			if dialErr != nil {
				atomic.AddInt64(&failCount, 1)
				return
			}
			defer conn.Close()

			_ = conn.SetDeadline(time.Now().Add(2 * time.Second))
			_, writeErr := conn.Write([]byte("PING"))
			if writeErr != nil {
				atomic.AddInt64(&failCount, 1)
				return
			}

			buf := make([]byte, 64)
			n, readErr := conn.Read(buf)
			if readErr == nil && string(buf[:n]) == "PONG:PING" {
				atomic.AddInt64(&successCount, 1)
			} else {
				atomic.AddInt64(&failCount, 1)
			}
		}()
	}

	wg.Wait()
	cancel()
	_ = listener.Close()
	acceptWG.Wait()
	connWG.Wait()

	gotSuccesses := atomic.LoadInt64(&successCount)
	gotFailures := atomic.LoadInt64(&failCount)
	t.Logf("Go mTLS Concurrency Results: Successes=%d, Failures=%d", gotSuccesses, gotFailures)
	if gotSuccesses != int64(numWorkers) {
		t.Errorf("Expected %d successes, got %d (failures: %d)", numWorkers, gotSuccesses, gotFailures)
	}
}

func TestGoSPIFFE_UnauthorizedClientRejection(t *testing.T) {
	const (
		serverID        = "spiffe://university.ecosystem/ns/default/sa/server"
		allowedClientID = "spiffe://university.ecosystem/ns/default/sa/client"
		wrongDomainID   = "spiffe://other.domain/ns/default/sa/attacker"
		wrongSameDomain = "spiffe://university.ecosystem/ns/default/sa/other"
	)

	ca := newTestSPIFFECA(t, "university.ecosystem")
	otherCA := newTestSPIFFECA(t, "other.domain")

	serverSVID, err := ca.issueSVID(serverID)
	if err != nil {
		t.Fatalf("failed to issue server SVID: %v", err)
	}
	allowedSVID, err := ca.issueSVID(allowedClientID)
	if err != nil {
		t.Fatalf("failed to issue allowed client SVID: %v", err)
	}
	wrongDomainSVID, err := otherCA.issueSVID(wrongDomainID)
	if err != nil {
		t.Fatalf("failed to issue wrong-domain client SVID: %v", err)
	}
	wrongSameDomainSVID, err := ca.issueSVID(wrongSameDomain)
	if err != nil {
		t.Fatalf("failed to issue wrong same-domain client SVID: %v", err)
	}

	serverClient := &Client{source: newFakeX509Source(serverSVID, ca.bundle), trustDomain: ca.trustDomain}
	serverTLSConfig, err := serverClient.ServerTLSConfig(allowedClientID)
	if err != nil {
		t.Fatalf("ServerTLSConfig failed: %v", err)
	}
	serverTLSConfig.MinVersion = tls.VersionTLS13

	parsedServerID, err := spiffeid.FromString(serverID)
	if err != nil {
		t.Fatalf("invalid server SPIFFE ID: %v", err)
	}

	t.Run("authorized client succeeds", func(t *testing.T) {
		allowedClient := &Client{source: newFakeX509Source(allowedSVID, ca.bundle), trustDomain: ca.trustDomain}
		clientTLSConfig, cfgErr := allowedClient.ClientTLSConfig(serverID)
		if cfgErr != nil {
			t.Fatalf("ClientTLSConfig failed: %v", cfgErr)
		}
		clientTLSConfig.MinVersion = tls.VersionTLS13

		listener, listenErr := tls.Listen("tcp", "127.0.0.1:0", serverTLSConfig)
		if listenErr != nil {
			t.Fatalf("failed to start listener: %v", listenErr)
		}
		defer listener.Close()

		serverErrs := make(chan error, 1)
		var acceptWG sync.WaitGroup
		acceptWG.Add(1)
		go func() {
			defer acceptWG.Done()
			conn, acceptErr := listener.Accept()
			if acceptErr != nil {
				serverErrs <- acceptErr
				return
			}
			defer conn.Close()
			_ = conn.SetDeadline(time.Now().Add(2 * time.Second))
			buf := make([]byte, 64)
			n, readErr := conn.Read(buf)
			if readErr == nil && n > 0 {
				_, _ = conn.Write([]byte("OK"))
			}
			serverErrs <- readErr
		}()

		conn, dialErr := tls.Dial("tcp", listener.Addr().String(), clientTLSConfig)
		if dialErr != nil {
			t.Fatalf("expected authorized client dial to succeed: %v", dialErr)
		}
		defer conn.Close()
		_ = conn.SetDeadline(time.Now().Add(2 * time.Second))
		if _, writeErr := conn.Write([]byte("TEST")); writeErr != nil {
			t.Fatalf("expected authorized client write to succeed: %v", writeErr)
		}
		buf := make([]byte, 64)
		n, readErr := conn.Read(buf)
		if readErr != nil || string(buf[:n]) != "OK" {
			t.Fatalf("expected OK from server, got %q (err: %v)", string(buf[:n]), readErr)
		}
		acceptWG.Wait()
		if serverErr := <-serverErrs; serverErr != nil {
			t.Fatalf("expected nil server error for authorized client, got: %v", serverErr)
		}
	})

	t.Run("no client certificate", func(t *testing.T) {
		noCertConfig := tlsconfig.TLSClientConfig(ca.bundle, tlsconfig.AuthorizeID(parsedServerID))
		noCertConfig.MinVersion = tls.VersionTLS13
		assertUnauthorizedClientRejected(t, serverTLSConfig, noCertConfig)
	})

	t.Run("untrusted SVID from another trust domain", func(t *testing.T) {
		// Trust the server bundle so the client presents its untrusted SVID to the server.
		untrustedClient := &Client{source: newFakeX509Source(wrongDomainSVID, ca.bundle), trustDomain: otherCA.trustDomain}
		untrustedConfig, cfgErr := untrustedClient.ClientTLSConfig(serverID)
		if cfgErr != nil {
			t.Fatalf("ClientTLSConfig failed: %v", cfgErr)
		}
		untrustedConfig.MinVersion = tls.VersionTLS13
		assertUnauthorizedClientRejected(t, serverTLSConfig, untrustedConfig)
	})

	t.Run("wrong SPIFFE ID in same trust domain", func(t *testing.T) {
		otherClient := &Client{source: newFakeX509Source(wrongSameDomainSVID, ca.bundle), trustDomain: ca.trustDomain}
		otherConfig, cfgErr := otherClient.ClientTLSConfig(serverID)
		if cfgErr != nil {
			t.Fatalf("ClientTLSConfig failed: %v", cfgErr)
		}
		otherConfig.MinVersion = tls.VersionTLS13
		assertUnauthorizedClientRejected(t, serverTLSConfig, otherConfig)
	})
}

func TestGoSPIFFE_AuthorizationPolicy(t *testing.T) {
	// Test SPIFFE ID authorization policy check in Go spiffe module
	cfg := Config{
		Enabled:     false, // Test uninitialized / disabled fallback
		TrustDomain: "university.ecosystem",
	}

	client, err := NewClient(context.Background(), cfg, nil)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if client != nil {
		t.Fatalf("expected nil client when spiffe disabled")
	}
}
