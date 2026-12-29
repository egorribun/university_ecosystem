package main

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/hex"
	"encoding/pem"
	"io"
	"log"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
	"github.com/university-ecosystem/file-processor/internal/config"
	"go.temporal.io/sdk/client"
	"google.golang.org/grpc/credentials"
)

// Observe the real SDK's first bytes, not just the options passed to a mock.
// The synthetic peer closes after reading the preface; it is not a Temporal server.
func TestConfiguredTemporalTransportWithoutAPIKey(t *testing.T) {
	for _, tc := range []struct {
		name        string
		environment string
		plaintext   bool
	}{
		{name: "production sends a TLS client hello", environment: "production"},
		{name: "development explicitly uses plaintext", environment: "development", plaintext: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			listener, err := net.Listen("tcp", "127.0.0.1:0")
			require.NoError(t, err)
			t.Cleanup(func() { require.NoError(t, listener.Close()) })

			var randomSecret [32]byte
			_, err = rand.Read(randomSecret[:])
			require.NoError(t, err)
			t.Setenv("FP_ENVIRONMENT", tc.environment)
			t.Setenv("FP_TEMPORAL_HOST", listener.Addr().String())
			t.Setenv("FP_TEMPORAL_TLS_DISABLED", strconv.FormatBool(tc.plaintext))
			t.Setenv("FP_TEMPORAL_API_KEY_FILE", "")
			t.Setenv("FP_MINIO_ACCESS_KEY", "access")
			t.Setenv("FP_MINIO_SECRET_KEY", hex.EncodeToString(randomSecret[:]))
			t.Setenv("FP_MINIO_SECURE", "true")
			t.Setenv("FP_OTLP_INSECURE", "false")
			t.Setenv("FP_GRPC_TLS_CERT_FILE", "/run/secrets/internal-grpc-mtls/tls.crt")
			t.Setenv("FP_GRPC_TLS_KEY_FILE", "/run/secrets/internal-grpc-mtls/tls.key")
			t.Setenv("FP_GRPC_CLIENT_CA_FILE", "/run/secrets/internal-grpc-mtls/ca.crt")
			t.Setenv("FP_GRPC_ALLOWED_CLIENT_URIS", "spiffe://university.ecosystem/ns/university-ecosystem/sa/gateway")
			t.Setenv("FP_PROCESSING_CAPABILITY_SECRET", hex.EncodeToString(randomSecret[:]))
			t.Setenv("FP_JWT_SECRET", "")
			t.Setenv("FP_RSA_PUBLIC_KEY_PEM", "")
			t.Setenv("FP_RSA_PUBLIC_KEY_FILE", "")
			t.Setenv("FP_JWKS_URL", "https://issuer.example/.well-known/jwks.json")

			cfg, err := config.Load()
			require.NoError(t, err)
			require.Empty(t, cfg.TemporalAPIKeyFile)

			type prefaceResult struct {
				data [5]byte
				err  error
			}
			observed := make(chan prefaceResult, 1)
			dialCtx, cancelDial := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancelDial()
			go func() {
				defer cancelDial()
				conn, acceptErr := listener.Accept()
				if acceptErr != nil {
					observed <- prefaceResult{err: acceptErr}
					return
				}
				defer conn.Close()
				if deadlineErr := conn.SetReadDeadline(time.Now().Add(5 * time.Second)); deadlineErr != nil {
					observed <- prefaceResult{err: deadlineErr}
					return
				}
				var result prefaceResult
				_, result.err = io.ReadFull(conn, result.data[:])
				observed <- result
			}()

			previousDial := dialTemporalFunc
			t.Cleanup(func() { dialTemporalFunc = previousDial })
			dialTemporalFunc = func(options client.Options) (client.Client, error) {
				return client.DialContext(dialCtx, options)
			}
			outerCtx, cancelOuter := context.WithCancel(context.Background())
			cancelOuter() // stop the application's retry loop after the real dial
			_, err = connectTemporal(outerCtx, cfg, discardLogger())
			require.Error(t, err)

			select {
			case result := <-observed:
				require.NoError(t, result.err)
				if tc.plaintext {
					require.Equal(t, "PRI *", string(result.data[:]))
				} else {
					require.Equal(t, byte(0x16), result.data[0], "expected TLS handshake record")
					require.Equal(t, byte(0x03), result.data[1], "expected TLS record version")
				}
			case <-time.After(time.Second):
				t.Fatal("Temporal SDK did not send a transport preface")
			}
		})
	}
}

func generateTestCAAndLeaf(t *testing.T, commonName string) (caPEM []byte, leafCert tls.Certificate, leafKeyPEM []byte) {
	t.Helper()
	now := time.Now()
	caKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	require.NoError(t, err)
	caTmpl := &x509.Certificate{
		SerialNumber:          big.NewInt(1),
		Subject:               pkix.Name{CommonName: commonName + " CA"},
		NotBefore:             now.Add(-time.Hour),
		NotAfter:              now.Add(time.Hour),
		KeyUsage:              x509.KeyUsageCertSign | x509.KeyUsageCRLSign,
		BasicConstraintsValid: true,
		IsCA:                  true,
	}
	caDER, err := x509.CreateCertificate(rand.Reader, caTmpl, caTmpl, &caKey.PublicKey, caKey)
	require.NoError(t, err)
	caCert, err := x509.ParseCertificate(caDER)
	require.NoError(t, err)
	caPEM = pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: caDER})

	leafKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	require.NoError(t, err)
	leafTmpl := &x509.Certificate{
		SerialNumber: big.NewInt(2),
		Subject:      pkix.Name{CommonName: commonName},
		NotBefore:    now.Add(-time.Hour),
		NotAfter:     now.Add(time.Hour),
		KeyUsage:     x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		IPAddresses:  []net.IP{net.ParseIP("127.0.0.1")},
	}
	leafDER, err := x509.CreateCertificate(rand.Reader, leafTmpl, caCert, &leafKey.PublicKey, caKey)
	require.NoError(t, err)
	leafCertPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: leafDER})
	leafPKCS8, err := x509.MarshalPKCS8PrivateKey(leafKey)
	require.NoError(t, err)
	leafKeyPEM = pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: leafPKCS8})

	leafCert, err = tls.X509KeyPair(leafCertPEM, leafKeyPEM)
	require.NoError(t, err)
	return caPEM, leafCert, leafKeyPEM
}

func startTestTLSServer(t *testing.T, cert tls.Certificate) string {
	t.Helper()
	rawLis, err := net.Listen("tcp", "127.0.0.1:0")
	require.NoError(t, err)
	tlsLis := tls.NewListener(rawLis, &tls.Config{
		MinVersion:   tls.VersionTLS12,
		Certificates: []tls.Certificate{cert},
		NextProtos:   []string{"h2"},
	})
	ctx, cancel := context.WithCancel(context.Background())
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		for {
			conn, acceptErr := tlsLis.Accept()
			if acceptErr != nil {
				return
			}
			wg.Add(1)
			go func(c net.Conn) {
				defer wg.Done()
				defer c.Close()
				if tlsConn, ok := c.(*tls.Conn); ok {
					_ = tlsConn.HandshakeContext(ctx)
				}
			}(conn)
		}
	}()
	t.Cleanup(func() {
		cancel()
		require.NoError(t, tlsLis.Close())
		wg.Wait()
	})
	return tlsLis.Addr().String()
}

func withEnvOverrides(base []string, overrides map[string]string) []string {
	out := make([]string, 0, len(base)+len(overrides))
	for _, entry := range base {
		key, _, ok := strings.Cut(entry, "=")
		if ok {
			if _, replace := overrides[key]; replace {
				continue
			}
		}
		out = append(out, entry)
	}
	for k, v := range overrides {
		out = append(out, k+"="+v)
	}
	return out
}

func TestTemporalTrustDirPreservesSystemBundle(t *testing.T) {
	if os.Getenv("FP_TEST_TRUST_SUBPROCESS") == "1" {
		mode := os.Getenv("FP_TEST_TRUST_MODE")
		temporalAddr := os.Getenv("FP_TEST_TEMPORAL_ADDR")
		systemAddr := os.Getenv("FP_TEST_SYSTEM_ADDR")
		systemURL := os.Getenv("FP_TEST_SYSTEM_URL")
		untrustedAddr := os.Getenv("FP_TEST_UNTRUSTED_ADDR")
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()

		tls13Dialer := tls.Dialer{Config: &tls.Config{MinVersion: tls.VersionTLS13}}
		conn, err := tls13Dialer.DialContext(ctx, "tcp", temporalAddr)
		require.NoError(t, err)
		require.NoError(t, conn.Close())

		switch mode {
		case "file-only":
			resp, getErr := defaultJWKSHTTPClient(nil).Get(systemURL)
			if resp != nil {
				_ = resp.Body.Close()
			}
			var unknownAuth x509.UnknownAuthorityError
			require.ErrorAs(t, getErr, &unknownAuth)
		case "bundle-and-dir":
			resp, getErr := defaultJWKSHTTPClient(nil).Get(systemURL)
			require.NoError(t, getErr)
			require.NotNil(t, resp)
			require.NoError(t, resp.Body.Close())
			require.Equal(t, http.StatusOK, resp.StatusCode)

			rawConn, dialErr := (&net.Dialer{}).DialContext(ctx, "tcp", systemAddr)
			require.NoError(t, dialErr)
			creds := credentials.NewTLS(&tls.Config{MinVersion: tls.VersionTLS12})
			hsConn, _, hsErr := creds.ClientHandshake(ctx, systemAddr, rawConn)
			if hsConn != nil {
				require.NoError(t, hsConn.Close())
			} else {
				_ = rawConn.Close()
			}
			require.NoError(t, hsErr)

			badConn, badErr := tls13Dialer.DialContext(ctx, "tcp", untrustedAddr)
			if badConn != nil {
				_ = badConn.Close()
			}
			var unknownAuth x509.UnknownAuthorityError
			require.ErrorAs(t, badErr, &unknownAuth)
		default:
			t.Fatalf("unexpected trust test mode %q", mode)
		}
		return
	}

	caTemporalPEM, temporalLeaf, temporalLeafKeyPEM := generateTestCAAndLeaf(t, "temporal")
	caSystemPEM, systemLeaf, _ := generateTestCAAndLeaf(t, "system")
	_, untrustedLeaf, _ := generateTestCAAndLeaf(t, "untrusted")

	tmpDir := t.TempDir()
	bundleFile := filepath.Join(tmpDir, "ca-certificates.crt")
	require.NoError(t, os.WriteFile(bundleFile, caSystemPEM, 0o600))

	trustDir := filepath.Join(tmpDir, "trust")
	require.NoError(t, os.Mkdir(trustDir, 0o700))
	require.NoError(t, os.WriteFile(filepath.Join(trustDir, "ca.crt"), caTemporalPEM, 0o600))
	require.NoError(t, os.WriteFile(filepath.Join(trustDir, "tls.key"), temporalLeafKeyPEM, 0o600))
	require.NoError(t, os.WriteFile(filepath.Join(trustDir, "token"), []byte("opaque-token-value\n"), 0o600))

	temporalAddr := startTestTLSServer(t, temporalLeaf)
	systemAddr := startTestTLSServer(t, systemLeaf)
	untrustedAddr := startTestTLSServer(t, untrustedLeaf)

	systemHTTP := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	systemHTTP.TLS = &tls.Config{
		MinVersion:   tls.VersionTLS12,
		Certificates: []tls.Certificate{systemLeaf},
	}
	systemHTTP.Config.ErrorLog = log.New(io.Discard, "", 0)
	systemHTTP.StartTLS()
	t.Cleanup(systemHTTP.Close)

	for _, tc := range []struct {
		mode        string
		sslCertFile string
		sslCertDir  string
	}{
		{
			mode:        "file-only",
			sslCertFile: filepath.Join(trustDir, "ca.crt"),
			sslCertDir:  "",
		},
		{
			mode:        "bundle-and-dir",
			sslCertFile: bundleFile,
			sslCertDir:  trustDir,
		},
	} {
		t.Run(tc.mode, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
			defer cancel()
			cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestTemporalTrustDirPreservesSystemBundle$")
			cmd.Env = withEnvOverrides(os.Environ(), map[string]string{
				"FP_TEST_TRUST_SUBPROCESS": "1",
				"FP_TEST_TRUST_MODE":       tc.mode,
				"FP_TEST_TEMPORAL_ADDR":    temporalAddr,
				"FP_TEST_SYSTEM_ADDR":      systemAddr,
				"FP_TEST_SYSTEM_URL":       systemHTTP.URL,
				"FP_TEST_UNTRUSTED_ADDR":   untrustedAddr,
				"SSL_CERT_FILE":            tc.sslCertFile,
				"SSL_CERT_DIR":             tc.sslCertDir,
			})
			output, err := cmd.CombinedOutput()
			require.NoError(t, err, "subprocess %s failed:\n%s", tc.mode, string(output))
		})
	}
}
