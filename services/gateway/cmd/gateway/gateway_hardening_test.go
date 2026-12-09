package main

import (
	"context"
	"crypto/tls"
	"errors"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"

	"github.com/alicebob/miniredis/v2"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"github.com/university-ecosystem/gateway/internal/config"
	"github.com/university-ecosystem/services/pkg/spiffe"
	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/propagation"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
	"google.golang.org/grpc"
	"google.golang.org/grpc/credentials"
	"google.golang.org/grpc/metadata"
)

func TestWave2_GO016_GO017_ARCH012_GatewayProxyOTelTransportAndWebTransportRemoval(t *testing.T) {
	t.Run("outbound HTTP proxy propagates child W3C traceparent", func(t *testing.T) {
		prevTP := otel.GetTracerProvider()
		prevProp := otel.GetTextMapPropagator()
		tp := sdktrace.NewTracerProvider(sdktrace.WithSampler(sdktrace.AlwaysSample()))
		t.Cleanup(func() {
			_ = tp.Shutdown(context.Background())
			otel.SetTracerProvider(prevTP)
			otel.SetTextMapPropagator(prevProp)
		})
		otel.SetTracerProvider(tp)
		otel.SetTextMapPropagator(propagation.NewCompositeTextMapPropagator(
			propagation.TraceContext{},
			propagation.Baggage{},
		))

		var backendTraceparent string
		backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			backendTraceparent = r.Header.Get("Traceparent")
			w.WriteHeader(http.StatusOK)
		}))
		defer backend.Close()

		mr := miniredis.RunT(t)
		cfg := &config.Config{
			Port:               "8080",
			BackendURL:         backend.URL,
			WsHubURL:           backend.URL,
			RedisURL:           "redis://" + mr.Addr() + "/3",
			RevocationRedisURL: "redis://" + mr.Addr() + "/0",
			JWTSecret:          "wave2-gateway-otel-test-secret-at-least-32-bytes",
			AllowedOrigins:     []string{"*"},
			Environment:        "testing",
		}
		router, err := setupRouter(cfg, initLogger(), nil, nil, t.Context())
		require.NoError(t, err)
		srv := httptest.NewServer(router)
		defer srv.Close()

		incomingParent := "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01"
		req, err := http.NewRequestWithContext(t.Context(), http.MethodGet, srv.URL+"/api/v1/campus/config", nil)
		require.NoError(t, err)
		req.Header.Set("Traceparent", incomingParent)
		resp, err := http.DefaultClient.Do(req)
		require.NoError(t, err)
		defer resp.Body.Close()

		assert.Equal(t, http.StatusOK, resp.StatusCode)
		assert.NotEmpty(t, backendTraceparent, "proxy must propagate traceparent to backend")
		assert.NotEqual(t, incomingParent, backendTraceparent, "otel proxy transport must emit gateway child span parent, not pass raw parent untouched")
	})

	t.Run("ARCH-012 /webtransport is not routed to ws-hub", func(t *testing.T) {
		wsHubHit := false
		wsHub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			wsHubHit = true
			w.WriteHeader(http.StatusOK)
		}))
		defer wsHub.Close()

		backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(http.StatusNotFound)
		}))
		defer backend.Close()

		mr := miniredis.RunT(t)
		cfg := &config.Config{
			Port:               "8080",
			BackendURL:         backend.URL,
			WsHubURL:           wsHub.URL,
			RedisURL:           "redis://" + mr.Addr() + "/3",
			RevocationRedisURL: "redis://" + mr.Addr() + "/0",
			JWTSecret:          "wave2-gateway-wt-test-secret-at-least-32-bytes",
			AllowedOrigins:     []string{"*"},
			Environment:        "testing",
		}
		router, err := setupRouter(cfg, initLogger(), nil, nil, t.Context())
		require.NoError(t, err)
		srv := httptest.NewServer(router)
		defer srv.Close()

		req, err := http.NewRequestWithContext(t.Context(), http.MethodGet, srv.URL+"/webtransport", nil)
		require.NoError(t, err)
		resp, err := http.DefaultClient.Do(req)
		require.NoError(t, err)
		defer resp.Body.Close()

		assert.Equal(t, http.StatusNotFound, resp.StatusCode)
		assert.False(t, wsHubHit, "gateway must not proxy /webtransport over HTTP/1.1 to ws-hub")
	})

	t.Run("GO-017 wsProxy uses separate transport and WsHubSpiffeID when https+SPIFFE", func(t *testing.T) {
		var mu sync.Mutex
		var requestedSpiffeIDs []string

		hooksMu.Lock()
		oldSpiffeTLS := newSpiffeClientTLSConfigFunc
		oldGRPC := newSpiffeGRPCCredentialsFunc
		newSpiffeClientTLSConfigFunc = func(_ *spiffe.Client, expectedServerID string) (*tls.Config, error) {
			mu.Lock()
			requestedSpiffeIDs = append(requestedSpiffeIDs, expectedServerID)
			mu.Unlock()
			return &tls.Config{MinVersion: tls.VersionTLS13}, nil
		}
		newSpiffeGRPCCredentialsFunc = func(_ *spiffe.Client, _ string) (credentials.TransportCredentials, error) {
			return nil, nil
		}
		hooksMu.Unlock()
		t.Cleanup(func() {
			hooksMu.Lock()
			newSpiffeClientTLSConfigFunc = oldSpiffeTLS
			newSpiffeGRPCCredentialsFunc = oldGRPC
			hooksMu.Unlock()
		})

		mr := miniredis.RunT(t)
		cfg := &config.Config{
			Port:               "8080",
			BackendURL:         "https://backend.internal:8000",
			WsHubURL:           "https://ws-hub.internal:8081",
			SpiffeEnabled:      true,
			BackendSpiffeID:    "spiffe://university.ecosystem/ns/default/sa/app",
			WsHubSpiffeID:      "spiffe://university.ecosystem/ns/default/sa/ws-hub",
			RedisURL:           "redis://" + mr.Addr() + "/3",
			RevocationRedisURL: "redis://" + mr.Addr() + "/0",
			JWTSecret:          "wave2-gateway-spiffe-test-secret-at-least-32-bytes",
			AllowedOrigins:     []string{"*"},
			Environment:        "testing",
		}
		_, err := setupRouter(cfg, initLogger(), nil, nil, t.Context(), &spiffe.Client{})
		require.NoError(t, err)

		mu.Lock()
		defer mu.Unlock()
		assert.Contains(t, requestedSpiffeIDs, "spiffe://university.ecosystem/ns/default/sa/app")
		assert.Contains(t, requestedSpiffeIDs, "spiffe://university.ecosystem/ns/default/sa/ws-hub")
	})

	t.Run("GO-017 wsProxy SPIFFE TLS failure fails closed", func(t *testing.T) {
		hooksMu.Lock()
		oldSpiffeTLS := newSpiffeClientTLSConfigFunc
		newSpiffeClientTLSConfigFunc = func(_ *spiffe.Client, expectedServerID string) (*tls.Config, error) {
			if expectedServerID == "spiffe://university.ecosystem/ns/default/sa/ws-hub" {
				return nil, errors.New("ws-hub spiffe tls failure")
			}
			return &tls.Config{MinVersion: tls.VersionTLS13}, nil
		}
		hooksMu.Unlock()
		t.Cleanup(func() {
			hooksMu.Lock()
			newSpiffeClientTLSConfigFunc = oldSpiffeTLS
			hooksMu.Unlock()
		})

		mr := miniredis.RunT(t)
		cfg := &config.Config{
			Port:               "8080",
			BackendURL:         "https://backend.internal:8000",
			WsHubURL:           "https://ws-hub.internal:8081",
			SpiffeEnabled:      true,
			BackendSpiffeID:    "spiffe://university.ecosystem/ns/default/sa/app",
			WsHubSpiffeID:      "spiffe://university.ecosystem/ns/default/sa/ws-hub",
			RedisURL:           "redis://" + mr.Addr() + "/3",
			RevocationRedisURL: "redis://" + mr.Addr() + "/0",
			JWTSecret:          "wave2-gateway-spiffe-err-test-secret-at-least-32-bytes",
			AllowedOrigins:     []string{"*"},
			Environment:        "testing",
		}
		_, err := setupRouter(cfg, initLogger(), nil, nil, t.Context(), &spiffe.Client{})
		require.ErrorContains(t, err, "ws-hub spiffe tls failure")
	})

	t.Run("GO-016 outbound gRPC client attaches OTel unary interceptor", func(t *testing.T) {
		prevTP := otel.GetTracerProvider()
		prevProp := otel.GetTextMapPropagator()
		tp := sdktrace.NewTracerProvider(sdktrace.WithSampler(sdktrace.AlwaysSample()))
		t.Cleanup(func() {
			_ = tp.Shutdown(context.Background())
			otel.SetTracerProvider(prevTP)
			otel.SetTextMapPropagator(prevProp)
		})
		otel.SetTracerProvider(tp)
		otel.SetTextMapPropagator(propagation.NewCompositeTextMapPropagator(
			propagation.TraceContext{},
			propagation.Baggage{},
		))

		var capturedMD metadata.MD
		interceptor := otelGRPCUnaryClientInterceptor()
		err := interceptor(context.Background(), "/file_processor.v1.FileProcessingService/ProcessFile", nil, nil, nil,
			func(ctx context.Context, _ string, _, _ any, _ *grpc.ClientConn, _ ...grpc.CallOption) error {
				capturedMD, _ = metadata.FromOutgoingContext(ctx)
				return nil
			})
		require.NoError(t, err)
		carrier := grpcMetadataCarrier(capturedMD)
		assert.NotEmpty(t, carrier.Get("traceparent"), "gRPC client interceptor must inject W3C traceparent metadata")
		assert.Empty(t, carrier.Get("nonexistent-header"))
		assert.Contains(t, carrier.Keys(), "traceparent")
	})
}
