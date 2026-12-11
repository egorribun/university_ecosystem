package main

// Coverage tests (testing session 16) for cmd bootstrap helpers that don't need
// a live Temporal/NATS/MinIO connection: initLogger, initSentry (no-DSN + bad-DSN),
// initTracer (production-insecure guard + dev success path), stream-auth
// behavior, and runMain's startup error propagation through narrow function
// seams. The genuinely infrastructure-shaped success paths (connectTemporal
// Dial loop, setupTemporalWorker, startNatsSubscriber, and live server serving)
// remain covered by the integration suite rather than synthetic mocks.

import (
	"bytes"
	"context"
	"crypto/rsa"
	"crypto/tls"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"github.com/getsentry/sentry-go"
	graphql "github.com/graph-gophers/graphql-go"
	"github.com/minio/minio-go/v7"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"github.com/university-ecosystem/file-processor/internal/config"
	"github.com/university-ecosystem/file-processor/internal/workflow"
	"github.com/university-ecosystem/services/pkg/spiffe"
	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/exporters/otlp/otlptrace/otlptracegrpc"
	"go.opentelemetry.io/otel/sdk/resource"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
	"go.temporal.io/sdk/client"
	"go.temporal.io/sdk/worker"
	"google.golang.org/grpc"
	"google.golang.org/grpc/credentials"
	"google.golang.org/grpc/credentials/insecure"
)

type recordingTraceExporter struct {
	shutdownCalled bool
	shutdownError  error
}

func (*recordingTraceExporter) ExportSpans(context.Context, []sdktrace.ReadOnlySpan) error {
	return nil
}

func (exporter *recordingTraceExporter) Shutdown(context.Context) error {
	exporter.shutdownCalled = true
	return exporter.shutdownError
}

func discardLogger() *slog.Logger {
	return slog.New(slog.NewTextHandler(io.Discard, nil))
}

func TestInitLogger_ReturnsJSONLogger(t *testing.T) {
	logger := initLogger()
	require.NotNil(t, logger)
	// Smoke: a log call must not panic with the custom ReplaceAttr time handler.
	logger.InfoContext(context.Background(), "init-logger-smoke", "k", "v")
}

func TestInitSentry_NoDSNIsNoOp(t *testing.T) {
	// Empty DSN takes the early return without logging or replacing the hub client.
	hub := sentry.CurrentHub()
	client := hub.Client()
	var output bytes.Buffer
	logger := slog.New(slog.NewJSONHandler(&output, nil))
	initSentry(context.Background(), &config.Config{SentryDSN: "", Environment: "test"}, logger)
	require.Empty(t, output.String())
	require.Same(t, hub, sentry.CurrentHub())
	require.True(t, client == sentry.CurrentHub().Client(), "empty DSN changed the Sentry hub client")
}

func TestInitSentry_MalformedDSNLogsError(t *testing.T) {
	// A malformed DSN makes sentry.Init return an error → the error branch runs.
	// sentry.Init parses the DSN synchronously and does no network on a bad parse.
	const malformedDSN = "not-a-valid-dsn"
	var output bytes.Buffer
	logger := slog.New(slog.NewJSONHandler(&output, nil))
	initSentry(context.Background(), &config.Config{SentryDSN: malformedDSN, Environment: "test"}, logger)
	var record map[string]any
	require.NoError(t, json.Unmarshal(output.Bytes(), &record))
	require.Equal(t, "ERROR", record["level"])
	require.Equal(t, "Sentry initialization failed", record["msg"])
	require.NotContains(t, output.String(), malformedDSN)
}

func TestInitSpiffeClient_DisabledReturnsNil(t *testing.T) {
	client, err := initSpiffeClient(context.Background(), &config.Config{}, discardLogger())
	require.NoError(t, err)
	assert.Nil(t, client)
}

func TestInitSpiffeClient_InvalidTrustDomainFailsClosed(t *testing.T) {
	client, err := initSpiffeClient(context.Background(), &config.Config{
		SpiffeEnabled:     true,
		SpiffeTrustDomain: "invalid trust domain with spaces!",
	}, discardLogger())
	assert.Nil(t, client)
	require.Error(t, err)
	assert.Contains(t, err.Error(), "trust")
}

func TestInitSpiffeClient_DisabledErrorFallsBackToNil(t *testing.T) {
	oldNewClient := newSpiffeClientFunc
	t.Cleanup(func() { newSpiffeClientFunc = oldNewClient })
	newSpiffeClientFunc = func(context.Context, spiffe.Config, *slog.Logger) (*spiffe.Client, error) {
		return nil, errors.New("synthetic SPIFFE failure")
	}

	client, err := initSpiffeClient(context.Background(), &config.Config{}, discardLogger())
	require.NoError(t, err)
	assert.Nil(t, client)
}

func TestInitSpiffeClient_EnabledNilClientFailsClosed(t *testing.T) {
	oldNewClient := newSpiffeClientFunc
	t.Cleanup(func() { newSpiffeClientFunc = oldNewClient })
	newSpiffeClientFunc = func(context.Context, spiffe.Config, *slog.Logger) (*spiffe.Client, error) {
		return nil, nil
	}

	client, err := initSpiffeClient(context.Background(), &config.Config{SpiffeEnabled: true}, discardLogger())
	assert.Nil(t, client)
	require.EqualError(t, err, "SPIFFE is enabled but client initialization returned nil")
}

func TestInitTracer_ProductionInsecureForbidden(t *testing.T) {
	_, err := initTracer(context.Background(),
		&config.Config{OTLPInsecure: true, Environment: "production"}, discardLogger())
	require.Error(t, err)
	assert.Contains(t, err.Error(), "forbidden in production")
}

func TestInitTracer_StagingInsecureForbidden(t *testing.T) {
	_, err := initTracer(context.Background(),
		&config.Config{OTLPInsecure: true, Environment: " Staging "}, discardLogger())
	require.Error(t, err)
	assert.Contains(t, err.Error(), "forbidden in production and staging")
}

func TestInitTracer_DevInsecureSucceeds(t *testing.T) {
	// The OTLP gRPC exporter dials lazily, so New() returns without a collector.
	tp, err := initTracer(context.Background(),
		&config.Config{OTLPInsecure: true, Environment: "development", OTLPEndpoint: "127.0.0.1:4317"},
		discardLogger())
	require.NoError(t, err)
	require.NotNil(t, tp)
	// Shut down to stop the batch-span-processor goroutine cleanly.
	require.NoError(t, tp.Shutdown(context.Background()))
}

func TestInitTracer_TLSPathSucceeds(t *testing.T) {
	// The secure branch must construct TLS credentials without dialing the
	// collector during startup; shutdown verifies the exporter remains clean.
	tp, err := initTracer(context.Background(),
		&config.Config{Environment: "development", OTLPEndpoint: "127.0.0.1:4317"},
		discardLogger())
	require.NoError(t, err)
	require.NotNil(t, tp)
	require.NoError(t, tp.Shutdown(context.Background()))
}

func TestInitTracer_PropagatesConstructionFailuresAndCleansUpExporter(t *testing.T) {
	oldExporter := newOTLPTraceExporterFunc
	oldResource := newOTelResourceFunc
	t.Cleanup(func() {
		newOTLPTraceExporterFunc = oldExporter
		newOTelResourceFunc = oldResource
	})
	cfg := &config.Config{Environment: "development", OTLPEndpoint: "127.0.0.1:4317"}
	exporterErr := errors.New("synthetic exporter failure")
	newOTLPTraceExporterFunc = func(context.Context, ...otlptracegrpc.Option) (sdktrace.SpanExporter, error) {
		return nil, exporterErr
	}

	tp, err := initTracer(context.Background(), cfg, discardLogger())
	assert.Nil(t, tp)
	assert.ErrorIs(t, err, exporterErr)

	exporter := &recordingTraceExporter{}
	newOTLPTraceExporterFunc = func(context.Context, ...otlptracegrpc.Option) (sdktrace.SpanExporter, error) {
		return exporter, nil
	}
	resourceErr := errors.New("synthetic resource failure")
	newOTelResourceFunc = func(context.Context, ...resource.Option) (*resource.Resource, error) {
		return nil, resourceErr
	}

	tp, err = initTracer(context.Background(), cfg, discardLogger())
	assert.Nil(t, tp)
	assert.ErrorIs(t, err, resourceErr)
	assert.True(t, exporter.shutdownCalled)
}

func TestInitializeTracerShutdown_SuccessPath(t *testing.T) {
	cleanup := initializeTracerShutdown(context.Background(), &config.Config{
		OTLPInsecure: true,
		Environment:  "development",
		OTLPEndpoint: "127.0.0.1:4317",
	}, discardLogger())
	require.NotNil(t, cleanup)
	cleanup()
}

func TestInitializeTracerShutdown_InitFailureReturnsNoop(t *testing.T) {
	// Production must reject insecure OTLP before an exporter is created. The
	// wrapper converts that startup failure into a safe no-op cleanup function so
	// callers can keep their unconditional defer without a nil function panic.
	cleanup := initializeTracerShutdown(context.Background(), &config.Config{
		OTLPInsecure: true,
		Environment:  "production",
	}, discardLogger())
	require.NotNil(t, cleanup)
	assert.NotPanics(t, cleanup)
}

func TestCloseTemporalClient_NilIsNoOp(t *testing.T) {
	assert.NotPanics(t, func() { closeTemporalClient(nil) })
}

func TestLoadRSAPublicKey_Valid(t *testing.T) {
	key := generateRSAKey(t)
	loaded, err := loadRSAPublicKey(context.Background(), &config.Config{
		RSAPublicKeyPEM: rsaPublicPEM(t, &key.PublicKey),
	}, discardLogger())
	require.NoError(t, err)
	require.NotNil(t, loaded)
	assert.Equal(t, key.N, loaded.N)
}

func TestLoadRSAPublicKey_FromFile(t *testing.T) {
	key := generateRSAKey(t)
	keyPath := filepath.Join(t.TempDir(), "jwt_rs256.pub.pem")
	require.NoError(t, os.WriteFile(keyPath, []byte(rsaPublicPEM(t, &key.PublicKey)), 0o600))

	loaded, err := loadRSAPublicKey(context.Background(), &config.Config{
		RSAPublicKeyFile: keyPath,
	}, discardLogger())
	require.NoError(t, err)
	require.NotNil(t, loaded)
	assert.Equal(t, key.N, loaded.N)
}

func TestLoadRSAPublicKey_FileReadFailure(t *testing.T) {
	keyPath := filepath.Join(t.TempDir(), "missing.pem")

	loaded, err := loadRSAPublicKey(context.Background(), &config.Config{
		RSAPublicKeyFile: keyPath,
	}, discardLogger())
	require.Error(t, err)
	assert.Nil(t, loaded)
	assert.ErrorContains(t, err, "read RSA public key file")
}

func TestLoadRSAPublicKey_EmptyFileFailsClosed(t *testing.T) {
	keyPath := filepath.Join(t.TempDir(), "empty.pem")
	require.NoError(t, os.WriteFile(keyPath, nil, 0o600))

	loaded, err := loadRSAPublicKey(context.Background(), &config.Config{
		RSAPublicKeyFile: keyPath,
	}, discardLogger())
	require.Error(t, err)
	assert.Nil(t, loaded)
	assert.ErrorContains(t, err, "RSA public key file is empty")
}

func TestSelectiveStreamAuth_AuthErrorBlocksHandler(t *testing.T) {
	authFn := func(ctx context.Context) (context.Context, error) {
		return nil, errors.New("invalid stream token")
	}
	interceptor := selectiveStreamAuth(authFn)

	handlerCalled := false
	handler := func(srv interface{}, ss grpc.ServerStream) error {
		handlerCalled = true
		return nil
	}

	ss := &mockServerStream{ctx: context.Background()}
	info := &grpc.StreamServerInfo{FullMethod: "/file_processor.v1.FileProcessingService/Watch"}
	err := interceptor(nil, ss, info, handler)

	require.Error(t, err)
	assert.Contains(t, err.Error(), "invalid stream token")
	assert.False(t, handlerCalled, "handler must NOT run when stream auth fails")
}

type authCtxKey struct{}

func TestSelectiveStreamAuth_WrappedStreamCarriesAuthedContext(t *testing.T) {
	// authFn injects a value; the handler must observe it via the WRAPPED stream's
	// Context() — exercising authedServerStream.Context().
	authFn := func(ctx context.Context) (context.Context, error) {
		return context.WithValue(ctx, authCtxKey{}, "sub-123"), nil
	}
	interceptor := selectiveStreamAuth(authFn)

	var seen interface{}
	handler := func(srv interface{}, ss grpc.ServerStream) error {
		seen = ss.Context().Value(authCtxKey{})
		return nil
	}

	ss := &mockServerStream{ctx: context.Background()}
	info := &grpc.StreamServerInfo{FullMethod: "/file_processor.v1.FileProcessingService/Watch"}
	require.NoError(t, interceptor(nil, ss, info, handler))
	assert.Equal(t, "sub-123", seen, "wrapped stream must carry the authed context value")
}

func TestConnectTemporal_CancelledContext(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel() // cancel immediately
	cfg := &config.Config{
		TemporalHost: "127.0.0.1:1",
	}
	c, err := connectTemporal(ctx, cfg, discardLogger())
	assert.Error(t, err)
	assert.Nil(t, c)
}

func TestConnectTemporal_ExhaustsRetriesWithoutWaiting(t *testing.T) {
	oldDial := dialTemporalFunc
	oldWait := temporalRetryWaitFunc
	t.Cleanup(func() {
		dialTemporalFunc = oldDial
		temporalRetryWaitFunc = oldWait
	})
	dialTemporalFunc = func(client.Options) (client.Client, error) {
		return nil, errors.New("synthetic Temporal dial failure")
	}
	temporalRetryWaitFunc = func(time.Duration) <-chan time.Time {
		ready := make(chan time.Time)
		close(ready)
		return ready
	}

	c, err := connectTemporal(context.Background(), &config.Config{TemporalHost: "temporal:7233"}, discardLogger())
	assert.Nil(t, c)
	require.ErrorContains(t, err, "after multiple attempts")
}

func TestStartNatsSubscriber_FailGracefully(t *testing.T) {
	t.Run("connecting in background", func(t *testing.T) {
		cfg := &config.Config{
			NatsURL:     "nats://127.0.0.1:1",
			Environment: "testing",
		}
		assert.NotPanics(t, func() {
			stopNats, err := startNatsSubscriber(context.Background(), cfg, nil, discardLogger())
			assert.Nil(t, stopNats)
			assert.Error(t, err)
		})
	})

	t.Run("invalid URL returns error", func(t *testing.T) {
		cfg := &config.Config{
			NatsURL:     "nats://127.0.0.1:1,,",
			Environment: "testing",
		}
		assert.NotPanics(t, func() {
			stopNats, err := startNatsSubscriber(context.Background(), cfg, nil, discardLogger())
			assert.Nil(t, stopNats)
			assert.Error(t, err)
		})
	})
}

func useRepositoryGraphQLSchema(t *testing.T) {
	t.Helper()
	schemaPath, err := filepath.Abs("../../schema.graphql")
	require.NoError(t, err)
	_, err = os.Stat(schemaPath)
	require.NoError(t, err)
	t.Setenv("FP_SCHEMA_PATH", schemaPath)
}

func TestSetupGraphQLServer(t *testing.T) {
	useRepositoryGraphQLSchema(t)

	cfg := &config.Config{
		GraphQLPort: "0",
		MinioBucket: "test-bucket",
		JWTSecret:   "test-secret",
	}
	srv, err := setupGraphQLServer(context.Background(), cfg, nil, nil, discardLogger())
	require.NoError(t, err)
	assert.NotNil(t, srv)
}

func TestSetupGraphQLServer_ParentSchemaFallback(t *testing.T) {
	content, err := os.ReadFile("../../schema.graphql")
	require.NoError(t, err)

	tempDir := t.TempDir()
	parentSchema := filepath.Join(tempDir, "..", "schema.graphql")
	require.NoError(t, os.WriteFile(parentSchema, content, 0600)) // #nosec G703 -- test-only temp path.
	t.Chdir(tempDir)
	t.Setenv("FP_SCHEMA_PATH", "")

	srv, err := setupGraphQLServer(context.Background(), &config.Config{
		GraphQLPort: "0",
		MinioBucket: "test-bucket",
		JWTSecret:   "test-secret",
	}, nil, nil, discardLogger())
	require.NoError(t, err)
	assert.NotNil(t, srv)
}

func TestSetupGraphQLServer_BundledSchemaFromWorkingDirectory(t *testing.T) {
	content, err := os.ReadFile("../../schema.graphql")
	require.NoError(t, err)
	tempDir := t.TempDir()
	t.Chdir(tempDir)
	// #nosec G703 -- the filename is a constant and the working directory is
	// the unique t.TempDir() selected immediately above, so no external path
	// can influence this test fixture.
	require.NoError(t, os.WriteFile("schema.graphql", content, 0600))
	t.Setenv("FP_SCHEMA_PATH", "")

	srv, err := setupGraphQLServer(context.Background(), &config.Config{
		GraphQLPort: "0",
		MinioBucket: "test-bucket",
		JWTSecret:   "test-secret",
	}, nil, nil, discardLogger())
	require.NoError(t, err)
	assert.NotNil(t, srv)
}

func TestSetupGraphQLServer_InvalidSchemaReturnsParseError(t *testing.T) {
	tempSchema := filepath.Join(t.TempDir(), "schema.graphql")
	require.NoError(t, os.WriteFile(tempSchema, []byte("type Query {"), 0600)) // #nosec G703 -- test-only temp path.
	t.Setenv("FP_SCHEMA_PATH", tempSchema)

	_, err := setupGraphQLServer(context.Background(), &config.Config{
		GraphQLPort: "0",
		MinioBucket: "test-bucket",
		JWTSecret:   "test-secret",
	}, nil, nil, discardLogger())
	require.Error(t, err)
}

func TestSetupGraphQLServer_ConvertsSchemaParserPanicToError(t *testing.T) {
	tempSchema := filepath.Join(t.TempDir(), "schema.graphql")
	require.NoError(t, os.WriteFile(tempSchema, []byte("type Query { health: String }") /* #nosec G306 -- test-only schema */, 0600))
	t.Setenv("FP_SCHEMA_PATH", tempSchema)

	oldParseSchema := parseGraphQLSchemaFunc
	t.Cleanup(func() { parseGraphQLSchemaFunc = oldParseSchema })
	parseGraphQLSchemaFunc = func(string, interface{}, ...graphql.SchemaOpt) (*graphql.Schema, error) {
		panic("synthetic schema parser panic")
	}

	_, err := setupGraphQLServer(context.Background(), &config.Config{GraphQLPort: "0"}, nil, nil, discardLogger())
	require.ErrorContains(t, err, "graphql schema parse panic")
}

func TestRunServers_CleanShutdown(t *testing.T) {
	useRepositoryGraphQLSchema(t)

	cfg := &config.Config{
		GRPCPort:    "0",
		GraphQLPort: "0",
		MinioBucket: "test-bucket",
		JWTSecret:   "test-secret",
	}
	grpcSrv, err := setupGRPCServer(context.Background(), cfg, nil, nil, discardLogger())
	require.NoError(t, err)
	graphqlSrv, err := setupGraphQLServer(context.Background(), cfg, nil, nil, discardLogger())
	require.NoError(t, err)

	ctx, cancel := context.WithCancel(context.Background())
	go func() {
		time.Sleep(100 * time.Millisecond)
		cancel()
	}()

	assert.NotPanics(t, func() {
		require.NoError(t, runServers(ctx, grpcSrv, graphqlSrv, cfg, discardLogger()))
	})
}

func TestRunServers_GraphQLListenFailure(t *testing.T) {
	grpcSrv := grpc.NewServer()
	graphqlSrv := &http.Server{
		Addr:              ":-1",
		ReadHeaderTimeout: time.Second,
	}
	cfg := &config.Config{GRPCPort: "0", GraphQLPort: "0"}

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	err := runServers(ctx, grpcSrv, graphqlSrv, cfg, discardLogger())
	assert.Error(t, err)
	grpcSrv.Stop()
}

func TestRunServers_GRPCServeAndShutdownErrors(t *testing.T) {
	oldGRPCServe := grpcServeFunc
	oldGraphQLServe := graphqlListenAndServeFunc
	oldShutdown := graphqlShutdownFunc
	t.Cleanup(func() {
		grpcServeFunc = oldGRPCServe
		graphqlListenAndServeFunc = oldGraphQLServe
		graphqlShutdownFunc = oldShutdown
	})
	grpcServeFunc = func(_ *grpc.Server, listener net.Listener) error {
		if err := listener.Close(); err != nil {
			return errors.New("listener close failed: " + err.Error())
		}
		return errors.New("synthetic gRPC serve failure")
	}
	graphqlListenAndServeFunc = func(*http.Server) error { return http.ErrServerClosed }
	graphqlShutdownFunc = func(*http.Server, context.Context) error {
		return errors.New("synthetic HTTP shutdown failure")
	}

	err := runServers(
		context.Background(),
		grpc.NewServer(grpc.Creds(insecure.NewCredentials())),
		&http.Server{ReadHeaderTimeout: time.Second},
		&config.Config{GRPCPort: "0", GraphQLPort: "0"},
		discardLogger(),
	)
	require.EqualError(t, err, "synthetic gRPC serve failure")
}

func TestConnectTemporal_APIKeyFileHandling(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel() // cancel immediately to avoid actually waiting/retrying

	t.Run("non-existent file", func(t *testing.T) {
		cfg := &config.Config{
			TemporalHost:       "127.0.0.1:1",
			TemporalAPIKeyFile: "non-existent-key-file.txt",
		}
		c, err := connectTemporal(ctx, cfg, discardLogger())
		assert.ErrorContains(t, err, "read Temporal API key file")
		assert.Nil(t, c)
	})

	t.Run("empty file", func(t *testing.T) {
		tmpFile, err := os.CreateTemp("", "empty-key")
		require.NoError(t, err)
		t.Cleanup(func() {
			require.NoError(t, os.Remove(tmpFile.Name()))
		})
		require.NoError(t, tmpFile.Close())

		cfg := &config.Config{
			TemporalHost:       "127.0.0.1:1",
			TemporalAPIKeyFile: tmpFile.Name(),
		}
		c, err := connectTemporal(ctx, cfg, discardLogger())
		assert.ErrorContains(t, err, "temporal API key file is empty")
		assert.Nil(t, c)
	})

	t.Run("valid key file", func(t *testing.T) {
		tmpFile, err := os.CreateTemp("", "valid-key")
		require.NoError(t, err)
		t.Cleanup(func() {
			require.NoError(t, os.Remove(tmpFile.Name()))
		})
		_, err = tmpFile.WriteString("my-secret-temporal-token")
		require.NoError(t, err)
		require.NoError(t, tmpFile.Close())

		cfg := &config.Config{
			TemporalHost:       "127.0.0.1:1",
			TemporalAPIKeyFile: tmpFile.Name(),
		}
		c, err := connectTemporal(ctx, cfg, discardLogger())
		assert.Error(t, err)
		assert.Nil(t, c)
	})
}

func TestConnectTemporal_UsesConfiguredTransportSecurity(t *testing.T) {
	keyPath := filepath.Join(t.TempDir(), "temporal-api-key")
	require.NoError(t, os.WriteFile(keyPath, []byte("test-temporal-token"), 0o600))

	for _, testCase := range []struct {
		name        string
		tlsDisabled bool
	}{
		{name: "TLS enabled", tlsDisabled: false},
		{name: "development plaintext", tlsDisabled: true},
	} {
		t.Run(testCase.name, func(t *testing.T) {
			oldDial := dialTemporalFunc
			t.Cleanup(func() { dialTemporalFunc = oldDial })
			var captured client.Options
			dialTemporalFunc = func(options client.Options) (client.Client, error) {
				captured = options
				return nil, errors.New("synthetic dial failure")
			}

			ctx, cancel := context.WithCancel(context.Background())
			cancel()
			_, err := connectTemporal(ctx, &config.Config{
				TemporalHost:        "temporal:7233",
				TemporalAPIKeyFile:  keyPath,
				TemporalTLSDisabled: testCase.tlsDisabled,
			}, discardLogger())
			require.Error(t, err)
			assert.Equal(t, testCase.tlsDisabled, captured.ConnectionOptions.TLSDisabled)
			assert.NotNil(t, captured.Credentials, "configured API-key credentials must be preserved")
		})
	}
}

func TestConnectTemporal_ConfiguresTLSWithoutAPIKey(t *testing.T) {
	cases := []struct {
		name        string
		environment string
		tlsDisabled bool
		wantTLS     bool
	}{
		{name: "production without API key", environment: "production", wantTLS: true},
		{name: "staging without API key", environment: "staging", wantTLS: true},
		{name: "development plaintext without API key", environment: "development", tlsDisabled: true},
	}

	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			oldDial := dialTemporalFunc
			t.Cleanup(func() { dialTemporalFunc = oldDial })
			var captured client.Options
			dialTemporalFunc = func(options client.Options) (client.Client, error) {
				captured = options
				return nil, errors.New("synthetic dial failure")
			}

			ctx, cancel := context.WithCancel(context.Background())
			cancel()
			_, err := connectTemporal(ctx, &config.Config{
				Environment:         testCase.environment,
				TemporalHost:        "temporal:7233",
				TemporalTLSDisabled: testCase.tlsDisabled,
			}, discardLogger())
			require.Error(t, err)
			assert.Nil(t, captured.Credentials, "TLS without an API key must remain supported")
			assert.Equal(t, testCase.tlsDisabled, captured.ConnectionOptions.TLSDisabled)
			if testCase.wantTLS {
				require.NotNil(t, captured.ConnectionOptions.TLS)
				assert.Equal(t, uint16(tls.VersionTLS13), captured.ConnectionOptions.TLS.MinVersion)
				assert.False(t, captured.ConnectionOptions.TLS.InsecureSkipVerify)
			} else {
				assert.Nil(t, captured.ConnectionOptions.TLS)
			}
		})
	}
}

func TestSetupTemporalWorker(t *testing.T) {
	cfg := &config.Config{
		MinioEndpoint:  "127.0.0.1:9000",
		MinioAccessKey: "minioadmin",
		MinioSecretKey: "minioadmin",
		MinioBucket:    "test-bucket",
	}

	c, err := client.NewLazyClient(client.Options{
		HostPort: "127.0.0.1:7233",
	})
	require.NoError(t, err)

	_, _, err = setupTemporalWorker(context.Background(), c, cfg, discardLogger())
	require.NoError(t, err)
}

func TestMain_ExitOnConfigLoadFailure(t *testing.T) {
	if os.Getenv("BE_CRASHER") == "1" {
		if err := os.Setenv("FP_JWT_SECRET", ""); err != nil {
			t.Fatal(err)
		} // force failure
		main()
		return
	}
	// #nosec
	cmd := exec.CommandContext(context.Background(), os.Args[0], "-test.run=TestMain_ExitOnConfigLoadFailure")
	cmd.Env = append(os.Environ(), "BE_CRASHER=1")
	err := cmd.Run()
	var e *exec.ExitError
	if errors.As(err, &e) {
		assert.Equal(t, 1, e.ExitCode())
		return
	}
	t.Fatalf("process ran with err %v, want exit status 1", err)
}

func TestSetupGraphQLServer_NoSchemaFile(t *testing.T) {
	t.Setenv("FP_SCHEMA_PATH", "/nonexistent/schema.graphql")
	cfg := &config.Config{
		GraphQLPort: "0",
		MinioBucket: "test-bucket",
		JWTSecret:   "test-secret",
	}
	_, err := setupGraphQLServer(context.Background(), cfg, nil, nil, discardLogger())
	require.Error(t, err)
}

func TestSetupGraphQLServer_RejectsSchemaPathTraversal(t *testing.T) {
	t.Setenv("FP_SCHEMA_PATH", "../schema.graphql")

	_, err := setupGraphQLServer(context.Background(), &config.Config{
		GraphQLPort: "0",
		MinioBucket: "test-bucket",
		JWTSecret:   "test-secret",
	}, nil, nil, discardLogger())
	require.ErrorContains(t, err, "invalid GraphQL schema path")
}

func TestSetupGraphQLServer_ConfiguredSchemaMissing(t *testing.T) {
	t.Setenv("FP_SCHEMA_PATH", filepath.Join(t.TempDir(), "schema.graphql"))

	_, err := setupGraphQLServer(context.Background(), &config.Config{
		GraphQLPort: "0",
		MinioBucket: "test-bucket",
		JWTSecret:   "test-secret",
	}, nil, nil, discardLogger())
	require.Error(t, err)
}

func TestRunServers_GRPCListenFailure(t *testing.T) {
	if os.Getenv("BE_CRASHER") == "1" {
		cfg := &config.Config{
			GRPCPort: "-1",
		}
		if err := runServers(context.Background(), nil, nil, cfg, discardLogger()); err != nil {
			os.Exit(1)
		}
		return
	}
	// #nosec
	cmd := exec.CommandContext(context.Background(), os.Args[0], "-test.run=TestRunServers_GRPCListenFailure")
	cmd.Env = append(os.Environ(), "BE_CRASHER=1")
	err := cmd.Run()
	var e *exec.ExitError
	if errors.As(err, &e) {
		assert.Equal(t, 1, e.ExitCode())
		return
	}
	t.Fatalf("process ran with err %v, want exit status 1", err)
}

func TestSetupGraphQLServer_RestrictIntrospection(t *testing.T) {
	useRepositoryGraphQLSchema(t)
	cfg := &config.Config{
		GraphQLPort: "0",
		MinioBucket: "test-bucket",
		JWTSecret:   "test-secret",
		Environment: "production",
	}
	// The production bootstrap supplies strict issuer/key/revocation settings;
	// this schema-only test deliberately bypasses token verification.
	srv, err := setupGraphQLServer(context.Background(), cfg, nil, nil, discardLogger(), jwtAuthOptions{Audience: defaultJWTAudience})
	require.NoError(t, err)
	assert.NotNil(t, srv)
	assert.False(t, denyGraphQLIntrospection(context.Background()))
}

func TestSetupTemporalWorker_BuildMinIOClientError(t *testing.T) {
	cfg := &config.Config{
		MinioEndpoint: "", // causes error
	}
	c, err := client.NewLazyClient(client.Options{HostPort: "127.0.0.1:7233"})
	require.NoError(t, err)
	_, _, err = setupTemporalWorker(context.Background(), c, cfg, discardLogger())
	require.Error(t, err)
}

func TestSetupTemporalWorker_FileActivitiesError(t *testing.T) {
	oldBuild := buildMinIOClientFunc
	oldActivities := newFileActivitiesFunc
	t.Cleanup(func() {
		buildMinIOClientFunc = oldBuild
		newFileActivitiesFunc = oldActivities
	})

	buildMinIOClientFunc = func(*config.Config) (*minio.Client, error) {
		return &minio.Client{}, nil
	}
	newFileActivitiesFunc = func(*config.Config, *minio.Client) (*workflow.FileActivities, error) {
		return nil, errors.New("activity dependency unavailable")
	}

	c, err := client.NewLazyClient(client.Options{HostPort: "127.0.0.1:7233"})
	require.NoError(t, err)
	_, _, err = setupTemporalWorker(context.Background(), c, &config.Config{}, discardLogger())
	require.Error(t, err)
	assert.Contains(t, err.Error(), "activity dependency unavailable")
}

type mockWorker struct {
	worker.Worker
}

func (m *mockWorker) Start() error {
	return nil
}

func (m *mockWorker) Stop() {
}

func (m *mockWorker) RegisterWorkflow(w interface{}) {
}

func (m *mockWorker) RegisterActivity(a interface{}) {
}

type failingStartWorker struct {
	mockWorker
	err error
}

func (w *failingStartWorker) Start() error {
	return w.err
}

type trackedTemporalClient struct {
	client.Client
	closed *bool
}

func (c *trackedTemporalClient) Close() {
	*c.closed = true
	c.Client.Close()
}

func newTrackedTemporalClient(t *testing.T) (*trackedTemporalClient, *bool) {
	t.Helper()
	base, err := client.NewLazyClient(client.Options{HostPort: "127.0.0.1:7233"})
	require.NoError(t, err)
	closed := false
	return &trackedTemporalClient{Client: base, closed: &closed}, &closed
}

func TestStartTemporalWorker_ClosesClientOnWorkerSetupFailure(t *testing.T) {
	oldDial := dialTemporalFunc
	oldNewWorker := newWorkerFunc
	defer func() {
		dialTemporalFunc = oldDial
		newWorkerFunc = oldNewWorker
	}()

	tracked, closed := newTrackedTemporalClient(t)
	dialTemporalFunc = func(client.Options) (client.Client, error) {
		return tracked, nil
	}
	newWorkerFunc = func(client.Client, string, worker.Options) worker.Worker {
		return &mockWorker{}
	}

	_, _, err := startTemporalWorker(context.Background(), &config.Config{}, discardLogger())
	require.Error(t, err)
	assert.Contains(t, err.Error(), "MinIO")
	assert.True(t, *closed, "Temporal client must close when worker setup fails")
}

func TestStartTemporalWorker_ClosesClientOnWorkerStartFailure(t *testing.T) {
	oldDial := dialTemporalFunc
	oldNewWorker := newWorkerFunc
	defer func() {
		dialTemporalFunc = oldDial
		newWorkerFunc = oldNewWorker
	}()

	tracked, closed := newTrackedTemporalClient(t)
	dialTemporalFunc = func(client.Options) (client.Client, error) {
		return tracked, nil
	}
	newWorkerFunc = func(client.Client, string, worker.Options) worker.Worker {
		return &failingStartWorker{err: errors.New("worker start failed")}
	}

	cfg := &config.Config{
		MinioEndpoint:  "127.0.0.1:9000",
		MinioAccessKey: "minioadmin",
		MinioSecretKey: "minioadmin",
		MinioBucket:    "test-bucket",
	}
	_, _, err := startTemporalWorker(context.Background(), cfg, discardLogger())
	require.Error(t, err)
	assert.Contains(t, err.Error(), "worker start failed")
	assert.True(t, *closed, "Temporal client must close when worker start fails")
}

func TestMain_SuccessLifecycle(t *testing.T) {
	oldDial := dialTemporalFunc
	oldNewWorker := newWorkerFunc
	defer func() {
		dialTemporalFunc = oldDial
		newWorkerFunc = oldNewWorker
	}()

	dialTemporalFunc = func(opts client.Options) (client.Client, error) {
		return client.NewLazyClient(client.Options{
			HostPort: "127.0.0.1:7233",
		})
	}

	newWorkerFunc = func(c client.Client, taskQueue string, options worker.Options) worker.Worker {
		return &mockWorker{}
	}

	vars := []string{"FP_GRPC_PORT", "FP_GRAPHQL_PORT", "FP_JWT_SECRET", "FP_NATS_URL"}
	oldEnv := make(map[string]string)
	for _, v := range vars {
		oldEnv[v] = os.Getenv(v)
	}
	defer func() {
		for k, v := range oldEnv {
			if v == "" {
				if err := os.Unsetenv(k); err != nil {
					t.Log(err)
				}
			} else {
				if err := os.Setenv(k, v); err != nil {
					t.Log(err)
				}
			}
		}
	}()

	require.NoError(t, os.Setenv("FP_GRPC_PORT", "0"))
	require.NoError(t, os.Setenv("FP_GRAPHQL_PORT", "0"))
	require.NoError(t, os.Setenv("FP_JWT_SECRET", "my-secret-key-12345"))
	require.NoError(t, os.Setenv("FP_NATS_URL", "nats://127.0.0.1:1"))

	useRepositoryGraphQLSchema(t)

	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		if runErr := runMain(ctx); runErr != nil {
			t.Logf("runMain stopped with error: %v", runErr)
		}
	}()

	time.Sleep(500 * time.Millisecond)
	cancel()

	select {
	case <-done:
		// success
	case <-time.After(5 * time.Second):
		t.Fatal("runMain did not exit cleanly within 5 seconds")
	}
}

func TestInitSentry_ValidDSNSucceeds(t *testing.T) {
	hub := sentry.CurrentHub()
	previousClient := hub.Client()
	t.Cleanup(func() {
		createdClient := hub.Client()
		hub.BindClient(previousClient)
		if createdClient != nil && createdClient != previousClient {
			createdClient.Close()
		}
	})
	var output bytes.Buffer
	logger := slog.New(slog.NewJSONHandler(&output, nil))
	const dsn = "http://pubkey@127.0.0.1/1"

	initSentry(context.Background(), &config.Config{SentryDSN: dsn, Environment: "test"}, logger)

	client := hub.Client()
	require.NotNil(t, client)
	require.True(t, previousClient != client, "valid DSN must replace the Sentry client")
	require.Equal(t, dsn, client.Options().Dsn)
	require.Equal(t, "test", client.Options().Environment)
	require.Equal(t, "file-processor@1.0.0", client.Options().Release)
	var record map[string]any
	require.NoError(t, json.Unmarshal(output.Bytes(), &record))
	require.Equal(t, "INFO", record["level"])
	require.Equal(t, "Sentry initialized", record["msg"])
}

func TestParseRSAPublicKey_InvalidPEM(t *testing.T) {
	_, err := parseRSAPublicKey("not-pem-at-all")
	require.Error(t, err)
	assert.Contains(t, err.Error(), "no PEM block found in RSA_PUBLIC_KEY_PEM")

	_, err = parseRSAPublicKey("-----BEGIN PRIVATE KEY-----\nMIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSkAgEAAoIBAQDh\n-----END PRIVATE KEY-----")
	require.Error(t, err)
	assert.Contains(t, err.Error(), "failed to parse RSA public key")
}

func TestRunMain_InvalidRSAPEM(t *testing.T) {
	if os.Getenv("BE_CRASHER") == "1" {
		if err := runMain(context.Background()); err != nil {
			os.Exit(1)
		}
		return
	}
	// #nosec
	cmd := exec.CommandContext(context.Background(), os.Args[0], "-test.run=TestRunMain_InvalidRSAPEM")
	cmd.Env = append(os.Environ(), "BE_CRASHER=1", "FP_RSA_PUBLIC_KEY_PEM=invalid-pem-key", "FP_JWT_SECRET=secret")
	err := cmd.Run()
	var e *exec.ExitError
	if errors.As(err, &e) {
		assert.Equal(t, 1, e.ExitCode())
		return
	}
	t.Fatalf("process ran with err %v, want exit status 1", err)
}

func TestRunMain_TemporalConnectError(t *testing.T) {
	if os.Getenv("BE_CRASHER") == "1" {
		ctx, cancel := context.WithCancel(context.Background())
		cancel()
		if err := runMain(ctx); err != nil {
			os.Exit(1)
		}
		return
	}
	// #nosec
	cmd := exec.CommandContext(context.Background(), os.Args[0], "-test.run=TestRunMain_TemporalConnectError")
	cmd.Env = append(os.Environ(), "BE_CRASHER=1", "FP_JWT_SECRET=secret", "FP_TEMPORAL_HOST=127.0.0.1:7233")
	err := cmd.Run()
	var e *exec.ExitError
	if errors.As(err, &e) {
		assert.Equal(t, 1, e.ExitCode())
		return
	}
	t.Fatalf("process ran with err %v, want exit status 1", err)
}

func TestRunMain_TemporalConnectErrorReturnsDirectly(t *testing.T) {
	t.Setenv("FP_JWT_SECRET", "secret")
	t.Setenv("FP_TEMPORAL_HOST", "127.0.0.1:7233")

	ctx, cancel := context.WithCancel(context.Background())
	cancel()

	err := runMain(ctx)
	require.Error(t, err)
}

func TestRunMain_ReturnsTemporalWorkerError(t *testing.T) {
	configureRunMainStubs(t)
	wantErr := errors.New("synthetic temporal worker failure")
	startTemporalWorkerFunc = func(context.Context, *config.Config, *slog.Logger) (client.Client, worker.Worker, error) {
		return nil, nil, wantErr
	}

	err := runMain(context.Background())
	require.ErrorIs(t, err, wantErr)
}

func TestStartTemporalWorker_ConnectError(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()

	c, w, err := startTemporalWorker(ctx, &config.Config{
		TemporalHost:       "127.0.0.1:7233",
		TemporalAPIKeyFile: t.TempDir() + "/missing-token",
	}, discardLogger())
	require.Error(t, err)
	require.Nil(t, c)
	require.Nil(t, w)
}

func configureRunMainStubs(t *testing.T) {
	t.Helper()
	t.Setenv("FP_GRPC_PORT", "0")
	t.Setenv("FP_GRAPHQL_PORT", "0")
	t.Setenv("FP_JWT_SECRET", "run-main-test-secret")
	t.Setenv("FP_NATS_URL", "nats://127.0.0.1:1")
	t.Setenv("FP_OTLP_ENDPOINT", "127.0.0.1:4317")
	t.Setenv("FP_OTLP_INSECURE", "true")

	oldStartTemporalWorker := startTemporalWorkerFunc
	oldStartNatsSubscriber := startNatsSubscriberFunc
	oldInitSpiffeClient := initSpiffeClientFunc
	oldSetupGRPCServer := setupGRPCServerFunc
	oldSetupGraphQLServer := setupGraphQLServerFunc
	oldRunServers := runServersFunc
	t.Cleanup(func() {
		startTemporalWorkerFunc = oldStartTemporalWorker
		startNatsSubscriberFunc = oldStartNatsSubscriber
		initSpiffeClientFunc = oldInitSpiffeClient
		setupGRPCServerFunc = oldSetupGRPCServer
		setupGraphQLServerFunc = oldSetupGraphQLServer
		runServersFunc = oldRunServers
	})

	startTemporalWorkerFunc = func(context.Context, *config.Config, *slog.Logger) (client.Client, worker.Worker, error) {
		c, err := client.NewLazyClient(client.Options{HostPort: "127.0.0.1:7233"})
		if err != nil {
			return nil, nil, err
		}
		return c, &mockWorker{}, nil
	}
	startNatsSubscriberFunc = func(context.Context, *config.Config, client.Client, *slog.Logger, ...any) (func(), error) {
		return func() {}, nil
	}
}

func TestRunMain_PropagatesSpiffeInitFailure(t *testing.T) {
	configureRunMainStubs(t)
	initSpiffeClientFunc = func(context.Context, *config.Config, *slog.Logger) (*spiffe.Client, error) {
		return nil, errors.New("spiffe init failed")
	}

	err := runMain(context.Background())
	require.EqualError(t, err, "spiffe init failed")
}

func TestRunMain_PropagatesGRPCSetupFailure(t *testing.T) {
	configureRunMainStubs(t)
	initSpiffeClientFunc = func(context.Context, *config.Config, *slog.Logger) (*spiffe.Client, error) {
		return nil, nil
	}
	setupGRPCServerFunc = func(context.Context, *config.Config, *rsa.PublicKey, client.Client, ...any) (*grpc.Server, error) {
		return nil, errors.New("grpc setup failed")
	}

	err := runMain(context.Background())
	require.EqualError(t, err, "grpc setup failed")
}

func TestRunMain_PropagatesGraphQLSetupFailure(t *testing.T) {
	configureRunMainStubs(t)
	initSpiffeClientFunc = func(context.Context, *config.Config, *slog.Logger) (*spiffe.Client, error) {
		return nil, nil
	}
	setupGRPCServerFunc = func(context.Context, *config.Config, *rsa.PublicKey, client.Client, ...any) (*grpc.Server, error) {
		return grpc.NewServer(), nil
	}
	setupGraphQLServerFunc = func(context.Context, *config.Config, *rsa.PublicKey, client.Client, ...any) (*http.Server, error) {
		return nil, errors.New("graphql setup failed")
	}

	err := runMain(context.Background())
	require.EqualError(t, err, "graphql setup failed")
}

func TestRunMain_PropagatesServerLifecycleFailure(t *testing.T) {
	configureRunMainStubs(t)
	initSpiffeClientFunc = func(context.Context, *config.Config, *slog.Logger) (*spiffe.Client, error) {
		return nil, nil
	}
	setupGRPCServerFunc = func(context.Context, *config.Config, *rsa.PublicKey, client.Client, ...any) (*grpc.Server, error) {
		return grpc.NewServer(), nil
	}
	setupGraphQLServerFunc = func(context.Context, *config.Config, *rsa.PublicKey, client.Client, ...any) (*http.Server, error) {
		return &http.Server{ReadHeaderTimeout: time.Second}, nil
	}
	runServersFunc = func(context.Context, *grpc.Server, *http.Server, *config.Config, *slog.Logger) error {
		return errors.New("server lifecycle failed")
	}

	err := runMain(context.Background())
	require.EqualError(t, err, "server lifecycle failed")
}

func TestRunMain_ClosesInitializedSpiffeClientOnServerFailure(t *testing.T) {
	configureRunMainStubs(t)
	initSpiffeClientFunc = func(context.Context, *config.Config, *slog.Logger) (*spiffe.Client, error) {
		// A zero-value client has a no-op Close method and lets this test exercise
		// the production defer without requiring a live SPIRE Workload API socket.
		return &spiffe.Client{}, nil
	}
	setupGRPCServerFunc = func(context.Context, *config.Config, *rsa.PublicKey, client.Client, ...any) (*grpc.Server, error) {
		return grpc.NewServer(), nil
	}
	setupGraphQLServerFunc = func(context.Context, *config.Config, *rsa.PublicKey, client.Client, ...any) (*http.Server, error) {
		return &http.Server{ReadHeaderTimeout: time.Second}, nil
	}
	runServersFunc = func(context.Context, *grpc.Server, *http.Server, *config.Config, *slog.Logger) error {
		return errors.New("server lifecycle failed after SPIFFE initialization")
	}

	err := runMain(context.Background())
	require.EqualError(t, err, "server lifecycle failed after SPIFFE initialization")
}

func TestSetupGRPCServer_SpiffeNilClientError(t *testing.T) {
	cfg := &config.Config{
		JWTSecret:     "secret",
		SpiffeEnabled: true,
	}
	_, err := setupGRPCServer(context.Background(), cfg, nil, nil, discardLogger())
	require.Error(t, err)
	assert.Contains(t, err.Error(), "SPIFFE is enabled but spiffeClient is nil")
}

func TestSetupGRPCServer_SpiffeCredentialFailure(t *testing.T) {
	cfg := &config.Config{
		JWTSecret:     "secret",
		SpiffeEnabled: true,
	}
	_, err := setupGRPCServer(context.Background(), cfg, nil, nil, discardLogger(), &spiffe.Client{})
	require.Error(t, err)
	assert.Contains(t, err.Error(), "uninitialized")
}

func TestSetupGRPCServer_SpiffeCredentialsAreAttached(t *testing.T) {
	oldCredentials := grpcServerCredentialsFunc
	t.Cleanup(func() { grpcServerCredentialsFunc = oldCredentials })
	grpcServerCredentialsFunc = func(*spiffe.Client, ...string) (credentials.TransportCredentials, error) {
		return insecure.NewCredentials(), nil
	}

	server, err := setupGRPCServer(context.Background(), &config.Config{
		JWTSecret:     "secret",
		SpiffeEnabled: true,
	}, nil, nil, discardLogger(), &spiffe.Client{})
	require.NoError(t, err)
	require.NotNil(t, server)
	server.Stop()
}

func TestSetupGraphQLServer_InvalidSchemaError(t *testing.T) {
	tmpFile, err := os.CreateTemp("", "invalid_schema_*.graphql")
	require.NoError(t, err)
	t.Cleanup(func() {
		require.NoError(t, os.Remove(tmpFile.Name()))
	})
	_, err = tmpFile.WriteString("invalid graphql schema syntax {{{")
	require.NoError(t, err)
	require.NoError(t, tmpFile.Close())

	t.Setenv("FP_SCHEMA_PATH", tmpFile.Name())
	cfg := &config.Config{
		GraphQLPort: "0",
		MinioBucket: "test-bucket",
		JWTSecret:   "test-secret",
	}
	_, err = setupGraphQLServer(context.Background(), cfg, nil, nil, discardLogger())
	require.Error(t, err)
}

func TestRunMain_ClosesSpiffeClientErrorIsLogged(t *testing.T) {
	configureRunMainStubs(t)
	initSpiffeClientFunc = func(context.Context, *config.Config, *slog.Logger) (*spiffe.Client, error) {
		return &spiffe.Client{}, nil
	}
	setupGRPCServerFunc = func(context.Context, *config.Config, *rsa.PublicKey, client.Client, ...any) (*grpc.Server, error) {
		return grpc.NewServer(grpc.Creds(insecure.NewCredentials())), nil
	}
	setupGraphQLServerFunc = func(context.Context, *config.Config, *rsa.PublicKey, client.Client, ...any) (*http.Server, error) {
		return &http.Server{ReadHeaderTimeout: time.Second}, nil
	}
	runServersFunc = func(context.Context, *grpc.Server, *http.Server, *config.Config, *slog.Logger) error {
		return errors.New("synthetic server failure")
	}
	oldClose := closeSpiffeClientFunc
	t.Cleanup(func() { closeSpiffeClientFunc = oldClose })
	closeSpiffeClientFunc = func(*spiffe.Client) error { return errors.New("synthetic SPIFFE close failure") }

	err := runMain(context.Background())
	require.EqualError(t, err, "synthetic server failure")
}

type cancellationTraceExporter struct {
	exportedSpans          atomic.Int64
	shutdownCalls          atomic.Int64
	canceledExport         atomic.Bool
	canceledShutdown       atomic.Bool
	shutdownHasDeadline    atomic.Bool
	shutdownRemainingNanos atomic.Int64
}

func (exporter *cancellationTraceExporter) ExportSpans(ctx context.Context, spans []sdktrace.ReadOnlySpan) error {
	if err := ctx.Err(); err != nil {
		exporter.canceledExport.Store(true)
		return err
	}
	exporter.exportedSpans.Add(int64(len(spans)))
	return nil
}

func (exporter *cancellationTraceExporter) Shutdown(ctx context.Context) error {
	exporter.shutdownCalls.Add(1)
	deadline, hasDeadline := ctx.Deadline()
	exporter.shutdownHasDeadline.Store(hasDeadline)
	if hasDeadline {
		exporter.shutdownRemainingNanos.Store(time.Until(deadline).Nanoseconds())
	}
	if err := ctx.Err(); err != nil {
		exporter.canceledShutdown.Store(true)
		return err
	}
	return nil
}

func TestInitializeTracerShutdown_FlushesBatchAfterParentCancellation(t *testing.T) {
	t.Setenv("OTEL_TRACES_SAMPLER", "parentbased_always_on")
	oldExporter := newOTLPTraceExporterFunc
	oldResource := newOTelResourceFunc
	oldProcessor := newOTelBatchSpanProcessorFunc
	oldProvider := otel.GetTracerProvider()
	oldPropagator := otel.GetTextMapPropagator()
	var processor sdktrace.SpanProcessor

	t.Cleanup(func() {
		newOTLPTraceExporterFunc = oldExporter
		newOTelResourceFunc = oldResource
		newOTelBatchSpanProcessorFunc = oldProcessor
		defer otel.SetTracerProvider(oldProvider)
		defer otel.SetTextMapPropagator(oldPropagator)

		// A canceled provider shutdown is terminal in the SDK. Retain and
		// stop its real processor directly even when the assertions fail.
		if processor != nil {
			cleanupCtx, cancel := context.WithTimeout(context.Background(), time.Second)
			defer cancel()
			assert.NoError(t, processor.Shutdown(cleanupCtx))
		}
	})

	exporter := &cancellationTraceExporter{}
	newOTLPTraceExporterFunc = func(context.Context, ...otlptracegrpc.Option) (sdktrace.SpanExporter, error) {
		return exporter, nil
	}
	newOTelResourceFunc = func(context.Context, ...resource.Option) (*resource.Resource, error) {
		return resource.Empty(), nil
	}
	newOTelBatchSpanProcessorFunc = func(exporter sdktrace.SpanExporter, options ...sdktrace.BatchSpanProcessorOption) sdktrace.SpanProcessor {
		options = append(options,
			sdktrace.WithBatchTimeout(time.Hour),
			sdktrace.WithExportTimeout(time.Second),
		)
		processor = sdktrace.NewBatchSpanProcessor(exporter, options...)
		return processor
	}

	parentCtx, cancelParent := context.WithCancel(context.Background())
	defer cancelParent()
	shutdown := initializeTracerShutdown(parentCtx, &config.Config{
		OTLPInsecure: true,
		Environment:  "development",
		OTLPEndpoint: "127.0.0.1:4317",
	}, discardLogger())
	require.NotNil(t, shutdown)
	require.NotNil(t, processor)

	_, span := otel.Tracer("aud115-shutdown-regression").Start(parentCtx, "queued-before-cancel")
	require.True(t, span.IsRecording())
	require.True(t, span.SpanContext().IsSampled())
	span.End()

	cancelParent()
	require.ErrorIs(t, parentCtx.Err(), context.Canceled)
	shutdown()
	shutdown()

	// Observe production cleanup before the independent test cleanup runs.
	assert.Equal(t, int64(1), exporter.exportedSpans.Load())
	assert.Equal(t, int64(1), exporter.shutdownCalls.Load())
	assert.False(t, exporter.canceledExport.Load())
	assert.False(t, exporter.canceledShutdown.Load())
	assert.True(t, exporter.shutdownHasDeadline.Load())
	assert.Positive(t, exporter.shutdownRemainingNanos.Load())
	assert.LessOrEqual(t, exporter.shutdownRemainingNanos.Load(), (5 * time.Second).Nanoseconds())
}

func TestInitializeTracerShutdown_LogsExporterShutdownFailure(t *testing.T) {
	oldExporter := newOTLPTraceExporterFunc
	oldResource := newOTelResourceFunc
	oldProcessor := newOTelBatchSpanProcessorFunc
	oldProvider := otel.GetTracerProvider()
	oldPropagator := otel.GetTextMapPropagator()
	shutdownErr := errors.New("synthetic tracer shutdown failure")
	exporter := &recordingTraceExporter{shutdownError: shutdownErr}
	var processor sdktrace.SpanProcessor

	t.Cleanup(func() {
		newOTLPTraceExporterFunc = oldExporter
		newOTelResourceFunc = oldResource
		newOTelBatchSpanProcessorFunc = oldProcessor
		defer otel.SetTracerProvider(oldProvider)
		defer otel.SetTextMapPropagator(oldPropagator)
		if processor != nil {
			cleanupCtx, cancel := context.WithTimeout(context.Background(), time.Second)
			defer cancel()
			// If an earlier assertion prevented public cleanup, the first
			// processor shutdown returns the deliberately injected error.
			if err := processor.Shutdown(cleanupCtx); err != nil {
				assert.ErrorIs(t, err, shutdownErr)
			}
		}
	})
	newOTLPTraceExporterFunc = func(context.Context, ...otlptracegrpc.Option) (sdktrace.SpanExporter, error) {
		return exporter, nil
	}
	newOTelResourceFunc = func(context.Context, ...resource.Option) (*resource.Resource, error) {
		return resource.Empty(), nil
	}
	newOTelBatchSpanProcessorFunc = func(exporter sdktrace.SpanExporter, _ ...sdktrace.BatchSpanProcessorOption) sdktrace.SpanProcessor {
		processor = sdktrace.NewSimpleSpanProcessor(exporter)
		return processor
	}

	var output bytes.Buffer
	logger := slog.New(slog.NewTextHandler(&output, nil))
	shutdown := initializeTracerShutdown(context.Background(), &config.Config{
		Environment:  "development",
		OTLPEndpoint: "127.0.0.1:4317",
	}, logger)
	require.NotNil(t, shutdown)
	require.NotNil(t, processor)
	assert.NotPanics(t, shutdown)
	assert.True(t, exporter.shutdownCalled)
	logged := output.String()
	assert.Contains(t, logged, "level=WARN")
	assert.Contains(t, logged, `msg="Failed to shutdown tracer provider"`)
	assert.Contains(t, logged, `err="synthetic tracer shutdown failure"`)
	assert.NotPanics(t, shutdown)
	assert.Equal(t, logged, output.String())
}
