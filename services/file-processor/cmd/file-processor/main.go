package main

import (
	"bytes"
	"context"
	"crypto/rsa"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"runtime/debug"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/golang-jwt/jwt/v5"
	"github.com/graph-gophers/graphql-go"
	graphqllog "github.com/graph-gophers/graphql-go/log"
	"github.com/graph-gophers/graphql-go/relay"
	"github.com/grpc-ecosystem/go-grpc-middleware/v2/interceptors/auth"
	grpc_prometheus "github.com/grpc-ecosystem/go-grpc-prometheus"
	"github.com/nats-io/nats.go"
	"github.com/prometheus/client_golang/prometheus/promhttp"
	"github.com/redis/go-redis/v9"
	enumspb "go.temporal.io/api/enums/v1"
	"go.temporal.io/sdk/client"
	"go.temporal.io/sdk/temporal"
	"go.temporal.io/sdk/worker"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/credentials"
	"google.golang.org/grpc/health"
	"google.golang.org/grpc/health/grpc_health_v1"
	"google.golang.org/grpc/reflection"
	"google.golang.org/grpc/status"

	"github.com/getsentry/sentry-go"
	"go.opentelemetry.io/contrib/instrumentation/google.golang.org/grpc/otelgrpc"
	"go.opentelemetry.io/contrib/instrumentation/net/http/otelhttp"
	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/exporters/otlp/otlptrace/otlptracegrpc"
	"go.opentelemetry.io/otel/propagation"
	"go.opentelemetry.io/otel/sdk/resource"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
	semconv "go.opentelemetry.io/otel/semconv/v1.27.0"

	pb "github.com/university-ecosystem/core/gen/go/file_processor/v1"
	"github.com/university-ecosystem/file-processor/internal/config"
	gql "github.com/university-ecosystem/file-processor/internal/graphql"
	"github.com/university-ecosystem/file-processor/internal/jobcontract"
	"github.com/university-ecosystem/file-processor/internal/middleware"
	"github.com/university-ecosystem/file-processor/internal/service"
	"github.com/university-ecosystem/file-processor/internal/workflow"
	"github.com/university-ecosystem/services/pkg/logging"
	"github.com/university-ecosystem/services/pkg/spiffe"
)

type contextKey string

const (
	userIDKey         contextKey = "user_id"
	tenantIDKey       contextKey = "tenant_id"
	graphqlSchemaName            = "schema.graphql"
)

var (
	newJWKSHTTPClientFunc     = newJWKSHTTPClient
	dialTemporalFunc          = client.Dial
	newWorkerFunc             = worker.New
	buildMinIOClientFunc      = workflow.BuildMinIOClient
	newFileActivitiesFunc     = workflow.NewFileActivities
	startTemporalWorkerFunc   = startTemporalWorker
	startNatsSubscriberFunc   = startNatsSubscriber
	drainSubscriptionFunc     = func(sub *nats.Subscription) error { return drainSubscriptionAndWait(sub, fileProcessDrainTimeout) }
	initSpiffeClientFunc      = initSpiffeClient
	setupGRPCServerFunc       = setupGRPCServer
	setupGraphQLServerFunc    = setupGraphQLServer
	runServersFunc            = runServers
	newSpiffeClientFunc       = spiffe.NewClient
	closeSpiffeClientFunc     = func(client *spiffe.Client) error { return client.Close() }
	grpcServerCredentialsFunc = func(client *spiffe.Client, allowedIDs ...string) (credentials.TransportCredentials, error) {
		return client.GRPCServerCredentials(allowedIDs...)
	}
	parseGraphQLSchemaFunc    = graphql.ParseSchema
	temporalRetryWaitFunc     = func(duration time.Duration) <-chan time.Time { return time.After(duration) }
	grpcServeFunc             = func(server *grpc.Server, listener net.Listener) error { return server.Serve(listener) }
	graphqlListenAndServeFunc = func(server *http.Server) error { return server.ListenAndServe() }
	graphqlShutdownFunc       = func(server *http.Server, ctx context.Context) error { return server.Shutdown(ctx) }
	parseJWTFunc              = func(tokenString string, keyFunc jwt.Keyfunc, options ...jwt.ParserOption) (*jwt.Token, error) {
		return jwt.Parse(tokenString, keyFunc, options...)
	}
	newOTLPTraceExporterFunc = func(ctx context.Context, options ...otlptracegrpc.Option) (sdktrace.SpanExporter, error) {
		return otlptracegrpc.New(ctx, options...)
	}
	newOTelResourceFunc = func(ctx context.Context, options ...resource.Option) (*resource.Resource, error) {
		return resource.New(ctx, options...)
	}
	newOTelBatchSpanProcessorFunc = sdktrace.NewBatchSpanProcessor
)

// legacyNatsJetStream keeps the legacy subscriber seam narrow enough to test
// message handling without replacing the production NATS client. The real
// nats.JetStreamContext is adapted below; tests can provide a deterministic
// callback harness instead of requiring a broker for every error branch.
type legacyNatsJetStream interface {
	QueueSubscribe(subject, queue string, cb nats.MsgHandler, opts ...nats.SubOpt) (*nats.Subscription, error)
	StreamNameBySubject(subject string, opts ...nats.JSOpt) (string, error)
	ConsumerInfo(stream, consumer string, opts ...nats.JSOpt) (*nats.ConsumerInfo, error)
	UpdateConsumer(stream string, cfg *nats.ConsumerConfig, opts ...nats.JSOpt) (*nats.ConsumerInfo, error)
}

type legacyNatsConnection interface {
	JetStream() (legacyNatsJetStream, error)
	Close()
}

type legacyNatsConnectionAdapter struct {
	conn *nats.Conn
}

func (a legacyNatsConnectionAdapter) JetStream() (legacyNatsJetStream, error) {
	return a.conn.JetStream()
}

func (a legacyNatsConnectionAdapter) Close() {
	a.conn.Close()
}

var connectLegacyNats = func(url string, opts ...nats.Option) (legacyNatsConnection, error) {
	conn, err := nats.Connect(url, opts...)
	if err != nil {
		return nil, err
	}
	return legacyNatsConnectionAdapter{conn: conn}, nil
}

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	if err := runMain(ctx); err != nil {
		os.Exit(1)
	}
}

func runMain(ctx context.Context) error {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	logger := initLogger()
	// Keep fallback slog.Default call sites (for example gRPC setup) behind the
	// same recursive redaction boundary as the explicitly injected logger.
	slog.SetDefault(logger)

	cfg, err := config.Load()
	if err != nil {
		logger.ErrorContext(ctx, "Failed to load configuration", "err", err)
		return err
	}

	// parse RSA public key for RS256 support.
	rsaPublicKey, err := loadRSAPublicKey(ctx, cfg, logger)
	if err != nil {
		return err
	}
	jwksClient, closeJWKS, err := newJWKSHTTPClientFunc(ctx, cfg, logger)
	if err != nil {
		return err
	}
	var keySet *rsaKeySetStore
	defer func() {
		cancel()
		keySet.Wait()
		logCloseError(ctx, logger, "Failed to close JWKS SPIFFE source", closeJWKS)
	}()
	keySet, err = initializeJWKSKeySet(ctx, cfg, rsaPublicKey, logger, jwksClient)
	if err != nil {
		logger.ErrorContext(ctx, "Failed to initialize JWKS verification", "err", err)
		return err
	}
	jwtOptions, replayGuard, closeRevocation, err := initRevocationAndReplay(ctx, cfg, rsaPublicKey, keySet, logger)
	if err != nil {
		return err
	}
	defer closeRevocation()
	initSentry(ctx, cfg, logger)

	defer initializeTracerShutdown(ctx, cfg, logger)()

	c, w, err := startTemporalWorkerFunc(ctx, cfg, logger)
	if err != nil {
		return err
	}
	defer closeTemporalClient(c)
	defer w.Stop()
	logger.InfoContext(ctx, "Temporal Worker started", "queue", "FILE_PROCESSING_TASK_QUEUE")

	drainNats, err := startDrainable(ctx, func(ctx context.Context) (func(), error) {
		return startNatsSubscriberFunc(ctx, cfg, c, logger, replayGuard)
	})
	if err != nil {
		logger.ErrorContext(ctx, "Failed to start NATS subscriber", "err", err)
		return err
	}
	// Drain NATS deliveries with a live subscriber context before canceling it
	// or closing Temporal and Redis clients during shutdown.
	defer drainNats()

	spiffeClient, err := initSpiffeClientFunc(ctx, cfg, logger)
	if err != nil {
		return err
	}
	defer closeSpiffeClientOnExit(ctx, logger, spiffeClient)

	grpcSrv, err := setupGRPCServerFunc(ctx, cfg, rsaPublicKey, c, spiffeClient, logger, jwtOptions, replayGuard)
	if err != nil {
		logger.ErrorContext(ctx, "Failed to setup gRPC server", "err", err)
		return err
	}

	graphqlSrv, err := setupGraphQLServerFunc(ctx, cfg, rsaPublicKey, c, logger, jwtOptions, replayGuard)
	if err != nil {
		logger.ErrorContext(ctx, "Failed to setup GraphQL server", "err", err)
		return err
	}

	serverCtx, cancelServers := context.WithCancel(context.WithoutCancel(ctx))
	shutdownDone := make(chan struct{})
	go func() {
		defer close(shutdownDone)
		select {
		case <-ctx.Done():
			drainNats()
			cancelServers()
		case <-serverCtx.Done():
		}
	}()
	defer func() {
		cancelServers()
		<-shutdownDone
	}()

	return runServersFunc(serverCtx, grpcSrv, graphqlSrv, cfg, logger)
}

// initRevocationAndReplay wires the optional shared Redis authority used for
// session revocation and one-time capability admission. Release deployments use
// the same Redis for both so replicas agree. The returned cleanup closes that
// client (a no-op without a Redis URL) and must be deferred by the caller. On
// error the cleanup has already run, so the caller only returns the error.
func initRevocationAndReplay(ctx context.Context, cfg *config.Config, rsaPublicKey *rsa.PublicKey, keySet *rsaKeySetStore, logger *slog.Logger) (jwtAuthOptions, pb.CapabilityReplayGuard, func(), error) {
	var revocationRedisClient *redis.Client
	var revocations revocationChecker
	closeRevocation := func() {}
	if redisURL := strings.TrimSpace(cfg.RevocationRedisURL); redisURL != "" {
		client, err := newRevocationRedisClient(ctx, redisURL)
		if err != nil {
			logger.ErrorContext(ctx, "Failed to initialize session revocation Redis", "err", err)
			return jwtAuthOptions{}, nil, nil, err
		}
		revocationRedisClient = client
		revocations = &redisRevocationChecker{client: client}
		closeRevocation = func() { closeRevocationRedis(ctx, logger, client) }
	}
	jwtOptions, err := strictJWTOptionsWithKeySet(cfg, rsaPublicKey, revocations, keySet)
	if err != nil {
		closeRevocation()
		logger.ErrorContext(ctx, "JWT security configuration is invalid", "err", err)
		return jwtAuthOptions{}, nil, nil, err
	}
	var replayGuard pb.CapabilityReplayGuard = pb.NewCapabilityReplayRegistry(0)
	if revocationRedisClient != nil {
		replayGuard = &redisCapabilityReplayGuard{client: revocationRedisClient}
	}
	return jwtOptions, replayGuard, closeRevocation, nil
}

// logCloseError runs a shutdown hook and records, rather than propagates, its
// failure because shutdown already has a return value committed.
func logCloseError(ctx context.Context, logger *slog.Logger, msg string, closeFn func() error) {
	if err := closeFn(); err != nil {
		logger.WarnContext(ctx, msg, "err", err)
	}
}

// startDrainable runs start with a context that outlives the shutdown signal of
// parent. The returned drain stops the subscriber and only then ends that
// context; further calls do nothing.
func startDrainable(parent context.Context, start func(context.Context) (func(), error)) (func(), error) {
	ctx, cancel := context.WithCancel(context.WithoutCancel(parent))
	stop, err := start(ctx)
	if err != nil {
		cancel()
		return nil, err
	}
	return sync.OnceFunc(func() {
		stop()
		cancel()
	}), nil
}

// closeSpiffeClientOnExit is deferred by runMain. A nil client means the
// SPIFFE workload API is disabled, so there is nothing to close.
func closeSpiffeClientOnExit(ctx context.Context, logger *slog.Logger, spiffeClient *spiffe.Client) {
	if spiffeClient == nil {
		return
	}
	logCloseError(ctx, logger, "Failed to close SPIFFE client", func() error {
		return closeSpiffeClientFunc(spiffeClient)
	})
}

func loadRSAPublicKey(ctx context.Context, cfg *config.Config, logger *slog.Logger) (*rsa.PublicKey, error) {
	publicKeyPEM := cfg.RSAPublicKeyPEM
	if publicKeyPEM == "" && cfg.RSAPublicKeyFile != "" {
		keyBytes, err := os.ReadFile(cfg.RSAPublicKeyFile)
		if err != nil {
			return nil, fmt.Errorf("read RSA public key file: %w", err)
		}
		publicKeyPEM = string(keyBytes)
		if strings.TrimSpace(publicKeyPEM) == "" {
			return nil, fmt.Errorf("RSA public key file is empty: %s", cfg.RSAPublicKeyFile)
		}
	}
	if publicKeyPEM == "" {
		return nil, nil
	}
	key, err := parseRSAPublicKey(publicKeyPEM)
	if err != nil {
		logger.ErrorContext(ctx, "Failed to parse RSA public key", "err", err)
		return nil, err
	}
	logger.InfoContext(ctx, "RS256 token verification enabled")
	return key, nil
}

func initializeTracerShutdown(ctx context.Context, cfg *config.Config, logger *slog.Logger) func() {
	tp, err := initTracer(ctx, cfg, logger)
	if err != nil {
		logger.ErrorContext(ctx, "OpenTelemetry initialization failed", "err", err)
		return func() {}
	}
	return func() {
		shutdownCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
		defer cancel()
		if shutErr := tp.Shutdown(shutdownCtx); shutErr != nil {
			logger.WarnContext(ctx, "Failed to shutdown tracer provider", "err", shutErr)
		}
	}
}

func startTemporalWorker(ctx context.Context, cfg *config.Config, logger *slog.Logger) (client.Client, worker.Worker, error) {
	c, err := connectTemporal(ctx, cfg, logger)
	if err != nil {
		logger.ErrorContext(ctx, "Failed to connect to Temporal", "addr", cfg.TemporalHost)
		return nil, nil, err
	}

	w, _, err := setupTemporalWorker(ctx, c, cfg, logger)
	if err != nil {
		logger.ErrorContext(ctx, "Failed to setup Temporal worker", "err", err)
		closeTemporalClient(c)
		return nil, nil, err
	}
	if err := w.Start(); err != nil {
		logger.ErrorContext(ctx, "Unable to start Temporal worker", "err", err)
		closeTemporalClient(c)
		return nil, nil, err
	}
	return c, w, nil
}

func closeTemporalClient(c client.Client) {
	if c == nil {
		return
	}
	c.Close()
}

func initSpiffeClient(ctx context.Context, cfg *config.Config, logger *slog.Logger) (*spiffe.Client, error) {
	client, err := newSpiffeClientFunc(ctx, spiffe.Config{
		Enabled:     cfg.SpiffeEnabled,
		SocketPath:  cfg.SpiffeEndpointSocket,
		TrustDomain: cfg.SpiffeTrustDomain,
		MySpiffeID:  cfg.SpiffeMyID,
	}, logger)
	if err != nil {
		logger.ErrorContext(ctx, "SPIFFE initialization failed", "err", err)
		if cfg.SpiffeEnabled {
			return nil, err
		}
		return nil, nil
	}
	if cfg.SpiffeEnabled && client == nil {
		logger.ErrorContext(ctx, "SPIFFE is enabled but client initialization returned nil")
		return nil, errors.New("SPIFFE is enabled but client initialization returned nil")
	}
	return client, nil
}

func initLogger() *slog.Logger {
	return logging.NewJSONLogger(os.Stdout, &slog.HandlerOptions{Level: slog.LevelInfo})
}

func initSentry(ctx context.Context, cfg *config.Config, logger *slog.Logger) {
	if cfg.SentryDSN == "" {
		return
	}
	err := sentry.Init(sentry.ClientOptions{
		Dsn:              cfg.SentryDSN,
		Environment:      cfg.Environment,
		Release:          "file-processor@1.0.0",
		TracesSampleRate: 1.0,
	})
	if err != nil {
		logger.ErrorContext(ctx, "Sentry initialization failed")
	} else {
		logger.InfoContext(ctx, "Sentry initialized", "environment", cfg.Environment)
	}
}

func connectTemporal(ctx context.Context, cfg *config.Config, logger *slog.Logger) (client.Client, error) {
	// Construct client options once before the retry loop. Includes service
	// token credentials when FP_TEMPORAL_API_KEY_FILE is set.
	opts := client.Options{
		HostPort: cfg.TemporalHost,
		ConnectionOptions: client.ConnectionOptions{
			TLSDisabled: cfg.TemporalTLSDisabled,
		},
	}
	// The Temporal SDK only auto-enables TLS for API-key credentials. Configure
	// the transport explicitly so anonymous TLS deployments are also protected.
	if !cfg.TemporalTLSDisabled {
		opts.ConnectionOptions.TLS = &tls.Config{MinVersion: tls.VersionTLS13}
	}

	if cfg.TemporalAPIKeyFile != "" {
		data, err := os.ReadFile(cfg.TemporalAPIKeyFile)
		if err != nil {
			return nil, fmt.Errorf("read Temporal API key file: %w", err)
		} else {
			token := strings.TrimSpace(string(data))
			if token == "" {
				return nil, fmt.Errorf("temporal API key file is empty: %s", cfg.TemporalAPIKeyFile)
			} else {
				// client.NewAPIKeyStaticCredentials AUTO-ENABLES
				// TLS unless ConnectionOptions.TLSDisabled is true (verified at
				// sdk-go/internal/client.go applyToOptions:
				//   if opts.TLS == nil && !opts.TLSDisabled { opts.TLS = &tls.Config{} }
				// ). Our dev compose runs plaintext gRPC at temporal:7233 (no TLS cert
				// in start-docker.ps1 for Temporal Server itself), so we MUST opt out
				// of auto-TLS or Dial fails with TLS handshake error. The Authorization:
				// Bearer <token> header is still attached via the credentials' gRPC
				// interceptor — only the transport-level TLS is bypassed.
				//
				// Production K8s deployments keep TLS enabled; only the local
				// plaintext Temporal dev server opts out through configuration.
				opts.Credentials = client.NewAPIKeyStaticCredentials(token)
				logger.InfoContext(ctx, "Attached Temporal service token",
					"token_chars", len(token),
					"tls_enabled", !cfg.TemporalTLSDisabled,
				)
			}
		}
	} else {
		logger.InfoContext(ctx, "No FP_TEMPORAL_API_KEY_FILE set; connecting to Temporal without auth")
	}

	var c client.Client
	var err error
	maxAttempts := 10
	for attempt := 1; attempt <= maxAttempts; attempt++ {
		c, err = dialTemporalFunc(opts)
		if err == nil {
			logger.InfoContext(ctx, "Connected to Temporal", "addr", cfg.TemporalHost)
			return c, nil
		}
		logger.WarnContext(ctx, "Failed to connect to Temporal, retrying...",
			"attempt", attempt,
			"addr", cfg.TemporalHost,
			"err", err,
		)
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-temporalRetryWaitFunc(time.Duration(attempt) * 2 * time.Second):
		}
	}
	return nil, fmt.Errorf("unable to create Temporal client after multiple attempts: %w", err)
}

const (
	// One image at a time: see maxCatmullRomBufferPixels in internal/workflow
	// for what one job holds.
	defaultMaxConcurrentActivities    = 1
	defaultMaxConcurrentWorkflowTasks = 32
)

func temporalWorkerOptions(cfg *config.Config) worker.Options {
	maxActivities := defaultMaxConcurrentActivities
	if cfg != nil && cfg.MaxConcurrentActivities > 0 {
		maxActivities = cfg.MaxConcurrentActivities
	}
	return worker.Options{
		MaxConcurrentActivityExecutionSize:     maxActivities,
		MaxConcurrentWorkflowTaskExecutionSize: defaultMaxConcurrentWorkflowTasks,
	}
}

func setupTemporalWorker(ctx context.Context, c client.Client, cfg *config.Config, logger *slog.Logger) (worker.Worker, *workflow.FileActivities, error) {
	w := newWorkerFunc(c, "FILE_PROCESSING_TASK_QUEUE", temporalWorkerOptions(cfg))
	w.RegisterWorkflow(workflow.FileProcessingWorkflow)

	minioClient, err := buildMinIOClientFunc(cfg)
	if err != nil {
		logger.ErrorContext(ctx, "Failed to initialize MinIO client", "err", err)
		return nil, nil, fmt.Errorf("failed to initialize MinIO client: %w", err)
	}

	activities, err := newFileActivitiesFunc(cfg, minioClient)
	if err != nil {
		logger.ErrorContext(ctx, "Failed to initialize file activities", "err", err)
		return nil, nil, fmt.Errorf("failed to initialize file activities: %w", err)
	}
	w.RegisterActivity(activities.ResizeImageActivity)

	return w, activities, nil
}

const (
	fileProcessSubject    = "files.process"
	fileProcessConsumer   = "file-processors-temporal"
	fileProcessMaxDeliver = 5
	// fileProcessNakDelay is the wait before the first redelivery; see nakDelay.
	fileProcessNakDelay     = 5 * time.Second
	fileProcessWorkflowTTL  = 30 * time.Minute
	fileProcessStartTimeout = 5 * time.Second
	// fileProcessDrainTimeout bounds how long shutdown waits for in-flight
	// deliveries after Drain; it covers one bounded workflow start with margin.
	fileProcessDrainTimeout = 2 * fileProcessStartTimeout
)

// drainSubscriptionAndWait drains sub and blocks until the client reports it
// closed, which happens only after the last in-flight callback has returned,
// or until timeout elapses. Subscription.Drain itself is asynchronous, so
// closing the connection immediately after it would abort the drain.
func drainSubscriptionAndWait(sub *nats.Subscription, timeout time.Duration) error {
	closed := sub.StatusChanged(nats.SubscriptionClosed)
	if err := sub.Drain(); err != nil {
		return err
	}
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	select {
	case <-closed:
		return nil
	case <-timer.C:
		return fmt.Errorf("NATS subscription drain did not finish within %s", timeout)
	}
}

// processDeliveryMessage is the small acknowledgement seam used by the
// callback. Keeping it transport-neutral makes every disposition testable
// without relying on a live broker or accidentally inspecting payload bytes.
type processDeliveryMessage interface {
	Payload() []byte
	Ack() error
	NakWithDelay(time.Duration) error
	Term() error
	// Deliveries counts how often the message was handed out, this time included.
	Deliveries() uint64
}

type natsProcessDeliveryMessage struct{ msg *nats.Msg }

func (m natsProcessDeliveryMessage) Payload() []byte { return m.msg.Data }
func (m natsProcessDeliveryMessage) Ack() error      { return m.msg.Ack() }
func (m natsProcessDeliveryMessage) NakWithDelay(d time.Duration) error {
	return m.msg.NakWithDelay(d)
}
func (m natsProcessDeliveryMessage) Term() error { return m.msg.Term() }

// Deliveries takes a message without JetStream metadata for a new one.
func (m natsProcessDeliveryMessage) Deliveries() uint64 {
	metadata, err := m.msg.Metadata()
	if err != nil {
		return 1
	}
	return metadata.NumDelivered
}

func startNatsSubscriber(ctx context.Context, cfg *config.Config, c client.Client, logger *slog.Logger, options ...any) (func(), error) {
	var replayGuard pb.CapabilityReplayGuard
	for _, option := range options {
		if guard, ok := option.(pb.CapabilityReplayGuard); ok {
			replayGuard = guard
		}
	}
	var opts []nats.Option
	if cfg.Environment == "testing" {
		opts = append(opts, nats.Timeout(50*time.Millisecond))
	} else {
		opts = append(opts, nats.RetryOnFailedConnect(true), nats.MaxReconnects(-1))
	}

	nc, err := connectLegacyNats(cfg.NatsURL, opts...)
	if err != nil {
		logger.ErrorContext(ctx, "Failed to connect to NATS (Legacy)", "err", err)
		return nil, fmt.Errorf("connect to NATS: %w", err)
	}

	js, err := nc.JetStream()
	if err != nil {
		logger.ErrorContext(ctx, "Failed to get JetStream context", "err", err)
		nc.Close()
		return nil, fmt.Errorf("initialize JetStream: %w", err)
	}

	stream, existing, err := reconcileFileProcessConsumer(js, fileProcessSubject, fileProcessConsumer)
	if err != nil {
		logger.ErrorContext(ctx, "Failed to reconcile NATS consumer", "err", err,
			"subject", fileProcessSubject, "consumer", fileProcessConsumer)
		nc.Close()
		return nil, fmt.Errorf("reconcile NATS consumer: %w", err)
	}

	var subOpts []nats.SubOpt
	if existing {
		subOpts = append(subOpts, nats.Bind(stream, fileProcessConsumer))
	} else {
		// QueueSubscribe creates the durable with explicit bounded delivery when
		// this is the first replica to start. A concurrent creator converges via
		// the reconciliation/refetch path in the NATS client.
		subOpts = append(subOpts, nats.Durable(fileProcessConsumer), nats.MaxDeliver(fileProcessMaxDeliver))
	}
	subOpts = append(subOpts, nats.ManualAck())
	sub, err := js.QueueSubscribe(fileProcessSubject, fileProcessConsumer, func(msg *nats.Msg) {
		handleFileProcessDelivery(ctx, natsProcessDeliveryMessage{msg: msg}, c, logger, []byte(strings.TrimSpace(cfg.ProcessingCapabilitySecret)), replayGuard)
	}, subOpts...)
	if err != nil {
		logger.ErrorContext(ctx, "Failed to subscribe to NATS queue", "err", err,
			"subject", fileProcessSubject, "consumer", fileProcessConsumer)
		nc.Close()
		return nil, fmt.Errorf("subscribe to NATS queue: %w", err)
	}

	var stopOnce sync.Once
	stopNats := func() {
		stopOnce.Do(func() {
			if sub != nil {
				if drainErr := drainSubscriptionFunc(sub); drainErr != nil {
					logger.WarnContext(ctx, "Failed to drain NATS subscription", "err", drainErr)
				}
			}
			nc.Close()
		})
	}
	return stopNats, nil
}

// reconcileFileProcessConsumer migrates the existing queue durable in place.
// It deliberately changes only MaxDeliver, preserving pending state and every
// other server-owned delivery setting. A bounded refetch loop handles two
// replicas racing during rollout without deleting/recreating the durable.
func reconcileFileProcessConsumer(js legacyNatsJetStream, subject, consumer string) (stream string, existing bool, err error) {
	stream, err = js.StreamNameBySubject(subject)
	if err != nil {
		return "", false, err
	}
	info, err := js.ConsumerInfo(stream, consumer)
	if errors.Is(err, nats.ErrConsumerNotFound) {
		return stream, false, nil
	}
	if err != nil {
		return "", false, err
	}
	if info == nil {
		return "", false, errors.New("NATS consumer info was nil")
	}
	if info.Config.MaxDeliver == fileProcessMaxDeliver {
		return stream, true, nil
	}

	for attempt := 0; attempt < 3; attempt++ {
		updated := info.Config
		updated.MaxDeliver = fileProcessMaxDeliver
		if _, updateErr := js.UpdateConsumer(stream, &updated); updateErr == nil {
			return stream, true, nil
		}
		// Another replica may have completed the update. Refetch before deciding
		// that reconciliation failed, and never delete/recreate the durable.
		latest, refetchErr := js.ConsumerInfo(stream, consumer)
		if refetchErr != nil {
			return "", false, refetchErr
		}
		if latest == nil {
			return "", false, errors.New("NATS consumer info was nil after update conflict")
		}
		if latest.Config.MaxDeliver == fileProcessMaxDeliver {
			return stream, true, nil
		}
		info = latest
	}
	return "", false, fmt.Errorf("consumer %q did not converge to MaxDeliver=%d", consumer, fileProcessMaxDeliver)
}

func handleFileProcessDelivery(ctx context.Context, msg processDeliveryMessage, c client.Client, logger *slog.Logger, capabilityOptions ...any) {
	defer func() {
		if recovered := recover(); recovered != nil {
			logger.ErrorContext(ctx, "Recovered panic while handling NATS file-process message",
				"reason", "callback_panic", "consumer", fileProcessConsumer)
			nakWithDelay(ctx, msg, logger, "callback_panic")
		}
	}()

	job, err := decodeProcessJob(msg.Payload())
	if err != nil {
		logger.ErrorContext(ctx, "Rejected NATS file-process message",
			"reason", "malformed_payload", "consumer", fileProcessConsumer)
		terminateWithFallback(ctx, msg, logger, "malformed_payload")
		return
	}
	if err := jobcontract.Validate(job.ID, job.Type, job.SourceKey, job.DestKey, job.Options); err != nil {
		var validationErr *jobcontract.ValidationError
		reason := "validation_error"
		if errors.As(err, &validationErr) && validationErr != nil {
			reason = validationErr.Code
		}
		logger.ErrorContext(ctx, "Rejected NATS file-process message",
			"reason", reason, "consumer", fileProcessConsumer)
		terminateWithFallback(ctx, msg, logger, reason)
		return
	}
	capabilitySecret, replayGuard := capabilityOptionsFrom(capabilityOptions...)
	var capabilityClaims pb.ProcessingCapabilityClaims
	var capabilityNow time.Time
	capabilityVerified := false
	if len(capabilitySecret) > 0 {
		capabilityNow = time.Now().UTC()
		claims, verifyErr := verifyProcessingCapabilityForJob(job, capabilitySecret, capabilityNow)
		if verifyErr != nil {
			logger.ErrorContext(ctx, "Rejected NATS file-process message",
				"reason", "capability_invalid", "consumer", fileProcessConsumer)
			terminateWithFallback(ctx, msg, logger, "capability_invalid")
			return
		}
		capabilityClaims = claims
		capabilityVerified = true
	}
	// Capability is transport-only metadata. Verify the original proof first
	// when verification is configured, then always strip the field before any
	// Temporal call so optional development-mode verification cannot persist an
	// untrusted bearer value in workflow history.
	job.Capability = ""
	if c == nil {
		logger.ErrorContext(ctx, "Failed to execute workflow from NATS",
			"reason", "temporal_client_unavailable", "consumer", fileProcessConsumer)
		nakWithDelay(ctx, msg, logger, "temporal_client_unavailable")
		return
	}

	opt := client.StartWorkflowOptions{
		ID:                       "file-process-" + job.ID,
		TaskQueue:                "FILE_PROCESSING_TASK_QUEUE",
		WorkflowExecutionTimeout: fileProcessWorkflowTTL,
		WorkflowIDReusePolicy:    enumspb.WORKFLOW_ID_REUSE_POLICY_REJECT_DUPLICATE,
	}
	wfCtx, wfCancel := context.WithTimeout(ctx, fileProcessStartTimeout)
	defer wfCancel()
	alreadyStarted, execErr := executeFileProcessWorkflow(wfCtx, c, opt, job)
	if execErr != nil {
		logger.ErrorContext(ctx, "Failed to execute workflow from NATS",
			"reason", "temporal_start_failed", "consumer", fileProcessConsumer)
		nakWithDelay(ctx, msg, logger, "temporal_start_failed")
		return
	}
	if alreadyStarted {
		ackProcessMessage(ctx, msg, logger, "workflow_already_started")
		return
	}
	// Temporal's deterministic workflow ID is the authoritative idempotency
	// boundary shared with the HTTP/gRPC ingresses. Consume the nonce only after
	// ExecuteWorkflow succeeds; a transient start failure must leave the proof
	// retryable. A failure to record this defense-in-depth signal cannot undo an
	// already-started workflow, so acknowledge the message and rely on Temporal's
	// REJECT_DUPLICATE policy for subsequent deliveries.
	if capabilityVerified && replayGuard != nil {
		accepted, replayErr := pb.ConsumeCapabilityReplay(
			ctx,
			replayGuard,
			capabilityClaims.Nonce,
			time.Unix(capabilityClaims.ExpiresAt, 0),
			capabilityNow,
		)
		if replayErr != nil {
			logger.ErrorContext(ctx, "Recorded NATS file-process workflow without replay admission",
				"reason", "capability_replay_record_failed", "consumer", fileProcessConsumer)
		} else if !accepted {
			logger.InfoContext(ctx, "NATS file-process workflow already has replay admission",
				"reason", "capability_replay_recorded_elsewhere", "consumer", fileProcessConsumer)
		}
	}
	ackProcessMessage(ctx, msg, logger, "workflow_started")
}

func capabilityOptionsFrom(options ...any) ([]byte, pb.CapabilityReplayGuard) {
	var capabilityKey []byte
	var replayGuard pb.CapabilityReplayGuard
	for _, option := range options {
		switch value := option.(type) {
		case []byte:
			if capabilityKey == nil {
				capabilityKey = value
			}
		case pb.CapabilityReplayGuard:
			replayGuard = value
		}
	}
	return capabilityKey, replayGuard
}

func verifyProcessingCapabilityForJob(job workflow.ProcessJob, secret []byte, now time.Time) (pb.ProcessingCapabilityClaims, error) {
	claims, err := pb.VerifyProcessingCapability(job.Capability, secret, now)
	if err != nil {
		return pb.ProcessingCapabilityClaims{}, err
	}
	if !claims.Matches(pb.ProcessingCapabilityExpectation{
		ID: job.ID, Type: job.Type, SourceKey: job.SourceKey, DestKey: job.DestKey,
		// The NATS envelope has no live user/session context. Those claims
		// were authenticated and bound at the HTTP/gRPC ingress; echo them
		// from the MAC-verified proof here so Matches still compares every
		// security-relevant field without making valid async proofs
		// impossible to consume.
		UserID: claims.UserID, SessionID: claims.SessionID, TenantID: claims.TenantID,
	}) {
		return pb.ProcessingCapabilityClaims{}, errors.New("processing capability does not match job")
	}
	return claims, nil
}

func executeFileProcessWorkflow(ctx context.Context, c client.Client, options client.StartWorkflowOptions, job workflow.ProcessJob) (bool, error) {
	_, err := c.ExecuteWorkflow(ctx, options, workflow.FileProcessingWorkflow, job)
	if temporal.IsWorkflowExecutionAlreadyStartedError(err) {
		return true, nil
	}
	return false, err
}

func closeRevocationRedis(ctx context.Context, logger *slog.Logger, client *redis.Client) {
	if err := closeRevocationRedisClientFunc(client); err != nil {
		logger.WarnContext(ctx, "Failed to close session revocation Redis", "err", err)
	}
}

func decodeProcessJob(payload []byte) (workflow.ProcessJob, error) {
	var job workflow.ProcessJob
	decoder := json.NewDecoder(bytes.NewReader(payload))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&job); err != nil {
		return workflow.ProcessJob{}, err
	}
	var trailing interface{}
	if err := decoder.Decode(&trailing); !errors.Is(err, io.EOF) {
		if err == nil {
			return workflow.ProcessJob{}, errors.New("multiple JSON values")
		}
		return workflow.ProcessJob{}, err
	}
	return job, nil
}

func ackProcessMessage(ctx context.Context, msg processDeliveryMessage, logger *slog.Logger, reason string) {
	if err := msg.Ack(); err != nil {
		logger.ErrorContext(ctx, "Failed to ack NATS file-process message",
			"reason", reason, "ack_error", true, "consumer", fileProcessConsumer)
		nakWithDelay(ctx, msg, logger, "ack_failed")
	}
}

func terminateWithFallback(ctx context.Context, msg processDeliveryMessage, logger *slog.Logger, reason string) {
	if err := msg.Term(); err != nil {
		logger.ErrorContext(ctx, "Failed to terminate NATS file-process message",
			"reason", reason, "term_error", true, "consumer", fileProcessConsumer)
		nakWithDelay(ctx, msg, logger, "term_failed")
	}
}

// nakDelay grows with the delivery count (5 s, 20 s, 80 s, 320 s), so that the
// deliveries span about seven minutes: long enough for a restart of Temporal or
// a deploy, and within the 15 minutes a processing capability lives.
func nakDelay(deliveries uint64) time.Duration {
	delay := fileProcessNakDelay
	for delivery := uint64(1); delivery < min(deliveries, fileProcessMaxDeliver-1); delivery++ {
		delay *= 4
	}
	return delay
}

func nakWithDelay(ctx context.Context, msg processDeliveryMessage, logger *slog.Logger, reason string) {
	if err := msg.NakWithDelay(nakDelay(msg.Deliveries())); err != nil {
		logger.ErrorContext(ctx, "Failed to delay NATS file-process message",
			"reason", reason, "nak_error", true, "consumer", fileProcessConsumer)
	}
}

// gRPC health probe (grpc.health.v1.Health) must be exempt
// from auth interceptors. grpc-health-probe binary used in compose-level
// healthcheck does not supply bearer tokens, matching the
// standard Kubernetes gRPC health check protocol convention.
const healthMethodPrefix = "/grpc.health.v1.Health/"

func selectiveUnaryAuth(authFn auth.AuthFunc) grpc.UnaryServerInterceptor {
	return func(ctx context.Context, req interface{}, info *grpc.UnaryServerInfo, handler grpc.UnaryHandler) (interface{}, error) {
		if strings.HasPrefix(info.FullMethod, healthMethodPrefix) {
			return handler(ctx, req)
		}
		newCtx, err := authFn(ctx)
		if err != nil {
			return nil, err
		}
		return handler(newCtx, req)
	}
}

func selectiveStreamAuth(authFn auth.AuthFunc) grpc.StreamServerInterceptor {
	return func(srv interface{}, ss grpc.ServerStream, info *grpc.StreamServerInfo, handler grpc.StreamHandler) error {
		if strings.HasPrefix(info.FullMethod, healthMethodPrefix) {
			return handler(srv, ss)
		}
		newCtx, err := authFn(ss.Context())
		if err != nil {
			return err
		}
		wrapped := &authedServerStream{ServerStream: ss, ctx: newCtx}
		return handler(srv, wrapped)
	}
}

type authedServerStream struct {
	grpc.ServerStream
	ctx context.Context
}

func (s *authedServerStream) Context() context.Context { return s.ctx }

func setupGRPCServer(ctx context.Context, cfg *config.Config, rsaPub *rsa.PublicKey, c client.Client, opts ...any) (*grpc.Server, error) {
	logger, spiffeClient, providedAuthOptions, replayGuard := parseGRPCServerOptions(opts...)
	authOptions, err := resolveGRPCAuthOptions(cfg, rsaPub, providedAuthOptions)
	if err != nil {
		return nil, err
	}
	if replayGuard == nil {
		replayGuard = pb.NewCapabilityReplayRegistry(0)
	}

	authFn := authFuncWithOptions(cfg.JWTSecret, rsaPub, logger, authOptions)
	serverOpts := []grpc.ServerOption{
		grpc.StatsHandler(otelgrpc.NewServerHandler()),
		grpc.ChainStreamInterceptor(
			grpc_prometheus.StreamServerInterceptor,
			selectiveStreamAuth(authFn),
		),
		grpc.ChainUnaryInterceptor(
			grpc_prometheus.UnaryServerInterceptor,
			selectiveUnaryAuth(authFn),
		),
	}

	serverOpts, err = addGRPCServerCredentials(ctx, cfg, spiffeClient, logger, serverOpts)
	if err != nil {
		return nil, err
	}

	grpcServer := grpc.NewServer(serverOpts...)

	capabilitySecret := []byte(strings.TrimSpace(cfg.ProcessingCapabilitySecret))
	pb.RegisterFileProcessingServiceServer(grpcServer, &service.Server{
		TemporalClient:    c,
		CapabilitySecret:  capabilitySecret,
		RequireCapability: len(capabilitySecret) > 0,
		ReplayGuard:       replayGuard,
	})
	reflection.Register(grpcServer)
	grpc_prometheus.Register(grpcServer)

	healthServer := health.NewServer()
	grpc_health_v1.RegisterHealthServer(grpcServer, healthServer)
	healthServer.SetServingStatus("", grpc_health_v1.HealthCheckResponse_SERVING)
	healthServer.SetServingStatus("file_processor.v1.FileProcessingService", grpc_health_v1.HealthCheckResponse_SERVING)

	return grpcServer, nil
}

func parseGRPCServerOptions(opts ...any) (*slog.Logger, *spiffe.Client, *jwtAuthOptions, pb.CapabilityReplayGuard) {
	logger := slog.Default()
	var spiffeClient *spiffe.Client
	var authOptions *jwtAuthOptions
	var replayGuard pb.CapabilityReplayGuard
	for _, opt := range opts {
		switch value := opt.(type) {
		case *slog.Logger:
			logger = value
		case *spiffe.Client:
			spiffeClient = value
		case jwtAuthOptions:
			copy := value
			authOptions = &copy
		case pb.CapabilityReplayGuard:
			replayGuard = value
		}
	}
	return logger, spiffeClient, authOptions, replayGuard
}

func resolveGRPCAuthOptions(cfg *config.Config, rsaPub *rsa.PublicKey, provided *jwtAuthOptions) (jwtAuthOptions, error) {
	if provided == nil {
		return strictJWTOptions(cfg, rsaPub, nil)
	}
	authOptions := provided.normalized()
	if err := validateJWTAuthOptions(authOptions, rsaPub); err != nil {
		return jwtAuthOptions{}, err
	}
	return authOptions, nil
}

func addGRPCServerCredentials(ctx context.Context, cfg *config.Config, spiffeClient *spiffe.Client, logger *slog.Logger, serverOpts []grpc.ServerOption) ([]grpc.ServerOption, error) {
	if cfg.SpiffeEnabled {
		if spiffeClient == nil {
			logger.ErrorContext(ctx, "SPIFFE is enabled but spiffeClient is nil")
			return nil, errors.New("SPIFFE is enabled but spiffeClient is nil")
		}
		creds, err := grpcServerCredentialsFunc(spiffeClient, cfg.AllowedClientSpiffeIDs...)
		if err != nil {
			logger.ErrorContext(ctx, "Failed to create SPIFFE gRPC server credentials", "err", err)
			return nil, fmt.Errorf("failed to create SPIFFE gRPC server credentials: %w", err)
		}
		return append(serverOpts, grpc.Creds(creds)), nil
	}
	if cfg.GRPCTLSCertFile == "" && cfg.GRPCTLSKeyFile == "" && cfg.GRPCClientCAFile == "" {
		return serverOpts, nil
	}
	creds, err := conventionalGRPCServerCredentials(cfg)
	if err != nil {
		return nil, err
	}
	return append(serverOpts, grpc.Creds(creds)), nil
}

func conventionalGRPCServerCredentials(cfg *config.Config) (credentials.TransportCredentials, error) {
	certificate, err := tls.LoadX509KeyPair(cfg.GRPCTLSCertFile, cfg.GRPCTLSKeyFile)
	if err != nil {
		return nil, fmt.Errorf("load gRPC server certificate: %w", err)
	}
	if err := validateConventionalServerCertificate(certificate, time.Now()); err != nil {
		return nil, err
	}
	caPEM, err := os.ReadFile(cfg.GRPCClientCAFile)
	if err != nil {
		return nil, fmt.Errorf("read gRPC client CA: %w", err)
	}
	clientCAs := x509.NewCertPool()
	if !clientCAs.AppendCertsFromPEM(caPEM) {
		return nil, errors.New("parse gRPC client CA: no certificates found")
	}
	if err := config.ValidateGRPCAllowedClientURIs(cfg.GRPCAllowedClientURIs); err != nil {
		return nil, err
	}
	allowedClientURIs := make(map[string]struct{}, len(cfg.GRPCAllowedClientURIs))
	for _, identity := range cfg.GRPCAllowedClientURIs {
		allowedClientURIs[identity] = struct{}{}
	}
	return credentials.NewTLS(&tls.Config{
		MinVersion:   tls.VersionTLS13,
		Certificates: []tls.Certificate{certificate},
		ClientCAs:    clientCAs,
		ClientAuth:   tls.RequireAndVerifyClientCert,
		VerifyConnection: func(state tls.ConnectionState) error {
			return verifyAllowedClientURI(allowedClientURIs, state)
		},
	}), nil
}

func verifyAllowedClientURI(allowedClientURIs map[string]struct{}, state tls.ConnectionState) error {
	if len(state.VerifiedChains) == 0 || len(state.VerifiedChains[0]) == 0 {
		return errors.New("verified client certificate chain is missing")
	}
	leaf := state.VerifiedChains[0][0]
	if leaf.IsCA {
		return errors.New("client certificate leaf must not be a CA")
	}
	now := time.Now()
	if now.Before(leaf.NotBefore) || now.After(leaf.NotAfter) {
		return errors.New("client certificate is outside its validity period")
	}
	if len(leaf.ExtKeyUsage) != 1 || leaf.ExtKeyUsage[0] != x509.ExtKeyUsageClientAuth || len(leaf.UnknownExtKeyUsage) != 0 {
		return errors.New("client certificate must be clientAuth-only")
	}
	identities := leaf.URIs
	if len(identities) != 1 {
		return errors.New("client certificate must contain exactly one URI SAN")
	}
	if err := config.ValidateGRPCAllowedClientURIs([]string{identities[0].String()}); err != nil {
		return errors.New("client certificate URI SAN is not canonical")
	}
	if _, allowed := allowedClientURIs[identities[0].String()]; allowed {
		return nil
	}
	return errors.New("client certificate URI SAN is not allowed")
}

func validateConventionalServerCertificate(certificate tls.Certificate, now time.Time) error {
	var leaf *x509.Certificate
	leafCount := 0
	for index, rawCertificate := range certificate.Certificate {
		parsed, err := x509.ParseCertificate(rawCertificate)
		if err != nil {
			return fmt.Errorf("parse gRPC server certificate chain: %w", err)
		}
		if !parsed.IsCA {
			leafCount++
			leaf = parsed
			if index != 0 {
				return errors.New("gRPC server certificate leaf must be first in the chain")
			}
		}
	}
	if leafCount != 1 || leaf == nil {
		return errors.New("gRPC server certificate must contain exactly one non-CA leaf")
	}
	if now.Before(leaf.NotBefore) || now.After(leaf.NotAfter) {
		return errors.New("gRPC server certificate is outside its validity period")
	}
	if len(leaf.ExtKeyUsage) != 1 || leaf.ExtKeyUsage[0] != x509.ExtKeyUsageServerAuth || len(leaf.UnknownExtKeyUsage) != 0 {
		return errors.New("gRPC server certificate must be serverAuth-only")
	}
	return nil
}

func schemaPathContainsParentSegment(path string) bool {
	for _, segment := range strings.FieldsFunc(path, func(r rune) bool {
		return r == '/' || r == '\\'
	}) {
		if segment == ".." {
			return true
		}
	}
	return false
}

func readConfiguredGraphQLSchema(path string) ([]byte, error) {
	cleanPath := filepath.Clean(path)
	if cleanPath == "." || filepath.Base(cleanPath) != graphqlSchemaName || schemaPathContainsParentSegment(path) {
		return nil, fmt.Errorf("invalid GraphQL schema path")
	}

	root, err := os.OpenRoot(filepath.Dir(cleanPath))
	if err != nil {
		return nil, fmt.Errorf("open GraphQL schema root: %w", err)
	}
	contents, readErr := root.ReadFile(filepath.Base(cleanPath))
	closeErr := root.Close()
	return contents, errors.Join(readErr, closeErr)
}

func readBundledGraphQLSchema() ([]byte, error) {
	contents, err := os.ReadFile(graphqlSchemaName)
	if err == nil {
		return contents, nil
	}
	return os.ReadFile(filepath.Join("..", graphqlSchemaName))
}

func loadGraphQLSchema() ([]byte, error) {
	if configuredPath := os.Getenv("FP_SCHEMA_PATH"); configuredPath != "" {
		return readConfiguredGraphQLSchema(configuredPath)
	}
	return readBundledGraphQLSchema()
}

func setupGraphQLServer(ctx context.Context, cfg *config.Config, rsaPub *rsa.PublicKey, c client.Client, options ...any) (srv *http.Server, err error) {
	logger := slog.Default()
	var authOptions jwtAuthOptions
	var authOptionsProvided bool
	var replayGuard pb.CapabilityReplayGuard
	for _, option := range options {
		switch value := option.(type) {
		case *slog.Logger:
			logger = value
		case jwtAuthOptions:
			authOptions = value
			authOptionsProvided = true
		case pb.CapabilityReplayGuard:
			replayGuard = value
		}
	}
	if !authOptionsProvided {
		authOptions, err = strictJWTOptions(cfg, rsaPub, nil)
	} else {
		authOptions = authOptions.normalized()
		err = validateJWTAuthOptions(authOptions, rsaPub)
	}
	if err != nil {
		return nil, err
	}
	if replayGuard == nil {
		replayGuard = pb.NewCapabilityReplayRegistry(0)
	}
	defer func() {
		if r := recover(); r != nil {
			logger.ErrorContext(ctx, "GraphQL schema parsing panicked", "panic", r)
			err = fmt.Errorf("graphql schema parse panic: %v", r)
		}
	}()

	s, readErr := loadGraphQLSchema()
	if readErr != nil {
		logger.ErrorContext(ctx, "schema.graphql not found", "err", readErr)
		return nil, readErr
	}

	resolver := &gql.Resolver{
		TemporalClient:    c,
		CapabilitySecret:  []byte(strings.TrimSpace(cfg.ProcessingCapabilitySecret)),
		RequireCapability: strings.TrimSpace(cfg.ProcessingCapabilitySecret) != "",
		ReplayGuard:       replayGuard,
	}

	// Enforce expanded field depth in the AST validator: lexical brace counts
	// in the HTTP middleware cannot account for named fragment spreads.
	schemaOpts := []graphql.SchemaOpt{graphql.MaxDepth(10), graphql.Logger(graphQLPanicLog(logger))}
	// Introspection is a development convenience only. Every other accepted
	// environment, test and testing included, withholds the schema (here) and
	// rejects the query outright (HTTP layer below), so a deployment can never
	// leak its schema by default.
	introspectionAllowed := strings.ToLower(strings.TrimSpace(cfg.Environment)) == "development"
	if !introspectionAllowed {
		schemaOpts = append(schemaOpts, graphql.RestrictIntrospection(denyGraphQLIntrospection))
	}

	schema, parseErr := parseGraphQLSchemaFunc(string(s), resolver, schemaOpts...)
	if parseErr != nil {
		logger.ErrorContext(ctx, "Failed to parse GraphQL schema", "err", parseErr)
		return nil, parseErr
	}
	mux := http.NewServeMux()
	var executor http.Handler = &relay.Handler{Schema: schema}
	if !introspectionAllowed {
		executor = middleware.RejectIntrospectionMiddleware(executor)
	}
	graphqlHandler := httpJWTMiddlewareWithOptions(cfg.JWTSecret, rsaPub, logger, authOptions,
		middleware.RequestTimeoutMiddleware(30*time.Second,
			middleware.MaxQueryDepthMiddleware(10, executor),
		),
	)
	mux.Handle("/graphql", graphqlHandler)
	mux.Handle("/metrics", promhttp.Handler())

	return &http.Server{
		Addr:              ":" + cfg.GraphQLPort,
		Handler:           otelhttp.NewHandler(mux, "graphql_metrics"),
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       15 * time.Second,
		WriteTimeout:      35 * time.Second,
		IdleTimeout:       120 * time.Second,
		MaxHeaderBytes:    1 << 13,
	}, nil
}

func denyGraphQLIntrospection(context.Context) bool { return false }

// graphQLPanicLog records a panic that graphql-go recovered in a resolver. The
// library's own logger prints the panic's words and every string of the request
// context, the signed-in user among them.
func graphQLPanicLog(logger *slog.Logger) graphqllog.LoggerFunc {
	return func(ctx context.Context, recovered any) {
		logger.ErrorContext(ctx, "Panic recovered",
			"panic", logging.PanicSummary(recovered), "stack", string(debug.Stack()))
	}
}

// grpcStopTimeout bounds how long shutdown waits for in-flight gRPC calls.
// Health.Watch streams stay open until their client disconnects, so an
// unbounded GracefulStop can block the process indefinitely.
const grpcStopTimeout = 10 * time.Second

// stopGRPCServer drains gRPC calls gracefully for at most timeout, then forces
// the remaining streams closed with Stop so shutdown always completes.
func stopGRPCServer(grpcSrv *grpc.Server, timeout time.Duration, logger *slog.Logger) {
	drained := make(chan struct{})
	go func() {
		defer close(drained)
		grpcSrv.GracefulStop()
	}()

	select {
	case <-drained:
		return
	case <-time.After(timeout):
	}

	logger.Warn("gRPC graceful stop timed out; forcing stop", "timeout", timeout)
	grpcSrv.Stop()
	<-drained
}

func runServers(ctx context.Context, grpcSrv *grpc.Server, graphqlSrv *http.Server, cfg *config.Config, logger *slog.Logger) error {
	lc := net.ListenConfig{}
	lis, err := lc.Listen(ctx, "tcp", ":"+cfg.GRPCPort)
	if err != nil {
		logger.ErrorContext(ctx, "Failed to listen for gRPC", "err", err)
		return err
	}

	baseCtx, cancelBase := context.WithCancel(context.WithoutCancel(ctx))
	defer cancelBase()
	graphqlSrv.BaseContext = func(net.Listener) context.Context { return baseCtx }

	errChan := make(chan error, 2)
	var serveWg sync.WaitGroup
	serveWg.Add(2)

	go func() {
		defer serveWg.Done()
		logger.InfoContext(ctx, "gRPC Server listening", "addr", ":"+cfg.GRPCPort)
		if err := grpcServeFunc(grpcSrv, lis); err != nil && !errors.Is(err, grpc.ErrServerStopped) {
			logger.ErrorContext(ctx, "failed to serve gRPC", "err", err)
			errChan <- err
		}
	}()

	go func() {
		defer serveWg.Done()
		logger.InfoContext(ctx, "GraphQL & Metrics Server listening", "addr", ":"+cfg.GraphQLPort)
		if err := graphqlListenAndServeFunc(graphqlSrv); err != nil && !errors.Is(err, http.ErrServerClosed) {
			logger.ErrorContext(ctx, "Failed to serve HTTP", "err", err)
			errChan <- err
		}
	}()

	var runErr error
	select {
	case <-ctx.Done():
	case err := <-errChan:
		logger.ErrorContext(ctx, "Server error, shutting down", "err", err)
		runErr = err
	}

	logger.InfoContext(ctx, "Shutting down servers...")

	stopGRPCServer(grpcSrv, grpcStopTimeout, logger)

	shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second) // parent ctx is already cancelled
	defer cancel()
	if err := graphqlShutdownFunc(graphqlSrv, shutdownCtx); err != nil { //nolint:contextcheck // uses fresh context because parent is cancelled
		logger.ErrorContext(ctx, "HTTP Server forced to shutdown", "err", err)
		logCloseError(ctx, logger, "Failed to close HTTP server", graphqlSrv.Close)
		cancelBase()
	}
	serveWg.Wait()

	return runErr
}

// parseRSAPublicKey parses a PEM-encoded RSA public key.
// enables RS256 token verification
// for parity with ws-hub and gateway services.
func parseRSAPublicKey(pemStr string) (*rsa.PublicKey, error) {
	block, _ := pem.Decode([]byte(pemStr))
	if block == nil {
		return nil, fmt.Errorf("no PEM block found in RSA_PUBLIC_KEY_PEM")
	}
	pub, err := x509.ParsePKIXPublicKey(block.Bytes)
	if err != nil {
		return nil, fmt.Errorf("failed to parse RSA public key: %w", err)
	}
	rsaPub, ok := pub.(*rsa.PublicKey)
	if !ok {
		return nil, fmt.Errorf("RSA_PUBLIC_KEY_PEM is not an RSA key (got %T)", pub)
	}
	if err := validateRSAPublicKey(rsaPub); err != nil {
		return nil, fmt.Errorf("invalid RSA public key: %w", err)
	}
	return rsaPub, nil
}

// jwtKeyFunc returns a jwt.Keyfunc that selects the verification key based on
// the token's signing algorithm.
//
// FIX-ALG-01: When an RSA public key is configured the deployment intends
// RS256-only. Accepting HS256 alongside RS256 would allow an attacker who
// knows (or can guess) the HMAC secret to forge tokens even after an RS256
// key rotation — a classic algorithm-confusion vulnerability. This matches
// the ws-hub behaviour (handlers.go) and the gateway keyFunc (auth.go).
func jwtKeyFunc(secret string, rsaPub *rsa.PublicKey) jwt.Keyfunc {
	return func(t *jwt.Token) (interface{}, error) {
		switch t.Method.(type) {
		case *jwt.SigningMethodRSA:
			if t.Method != jwt.SigningMethodRS256 || t.Method.Alg() != "RS256" {
				return nil, fmt.Errorf("unexpected RSA signing method: %v", t.Header["alg"])
			}
			if rsaPub == nil {
				return nil, fmt.Errorf("RS256 token received but no RSA public key configured")
			}
			return rsaPub, nil
		case *jwt.SigningMethodHMAC:
			if t.Method != jwt.SigningMethodHS256 || t.Method.Alg() != "HS256" {
				return nil, fmt.Errorf("unexpected HMAC signing method: %v", t.Header["alg"])
			}
			// FIX-ALG-01: Reject HS256 when RS256 is configured — RS256-only deployments
			// must not fall back to HMAC, which would open an algorithm-confusion path.
			if rsaPub != nil {
				return nil, fmt.Errorf("HS256 token rejected: RS256 is configured and HS256 is not accepted alongside it")
			}
			if secret == "" {
				return nil, fmt.Errorf("HS256 token received but no JWT secret configured")
			}
			return []byte(secret), nil
		default:
			return nil, fmt.Errorf("unexpected signing method: %v", t.Header["alg"])
		}
	}
}

// checkJWTAlgHeader rejects downgraded non-RS256 JWT headers when RS256 is required.
func checkJWTAlgHeader(tokenStr string, requireRS256 bool, log *slog.Logger, r *http.Request) bool {
	if !requireRS256 {
		return true
	}
	parts := strings.SplitN(tokenStr, ".", 3)
	if len(parts) == 3 {
		if headerBytes, decErr := base64.RawURLEncoding.DecodeString(parts[0]); decErr == nil {
			var hdr struct {
				Alg string `json:"alg"`
			}
			if jsonErr := json.Unmarshal(headerBytes, &hdr); jsonErr == nil && hdr.Alg != "RS256" {
				log.WarnContext(r.Context(), "GraphQL HTTP JWT algorithm downgrade attempt rejected",
					"event", "jwt_alg_downgrade",
				)
				return false
			}
		}
	}
	return true
}

func httpJWTMiddlewareWithOptions(secret string, rsaPub *rsa.PublicKey, log *slog.Logger, options jwtAuthOptions, next http.Handler) http.Handler {
	if log == nil {
		log = slog.Default()
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		authHeader := r.Header.Get("Authorization")
		const prefix = "Bearer "
		if len(authHeader) <= len(prefix) || authHeader[:len(prefix)] != prefix {
			log.WarnContext(r.Context(), "GraphQL HTTP request missing or malformed Authorization header")
			http.Error(w, "Unauthorized", http.StatusUnauthorized)
			return
		}
		tokenStr := authHeader[len(prefix):]

		if !checkJWTAlgHeader(tokenStr, rsaPub != nil || options.RequireRS256, log, r) {
			http.Error(w, "Unauthorized", http.StatusUnauthorized)
			return
		}

		claims, err := parseAndValidateJWT(r.Context(), tokenStr, secret, rsaPub, options)
		if err != nil {
			log.WarnContext(r.Context(), "GraphQL HTTP JWT validation failed",
				"error_type", fmt.Sprintf("%T", err),
				"error_reason", authFailureReason(err),
			)
			if errors.Is(err, errRevocationStoreUnavailable) {
				http.Error(w, "Service Unavailable", http.StatusServiceUnavailable)
				return
			}
			if errors.Is(err, errInactiveToken) {
				http.Error(w, "Forbidden", http.StatusForbidden)
				return
			}
			http.Error(w, "Unauthorized", http.StatusUnauthorized)
			return
		}
		ctx := r.Context()
		sub := claims["sub"].(string)
		ctx = context.WithValue(ctx, userIDKey, sub)
		// Tenant identity must come from the verified token. HTTP headers are
		// caller-controlled and cannot establish tenant membership.
		tenantID, _ := claims["tenant_id"].(string)
		if tenantID != "" {
			ctx = context.WithValue(ctx, tenantIDKey, tenantID)
		}
		sessionID := claims["jti"].(string)
		ctx = pb.WithProcessingIdentity(ctx, pb.ProcessingIdentity{
			UserID: sub, SessionID: sessionID, TenantID: tenantID,
		})
		r = r.WithContext(ctx)

		next.ServeHTTP(w, r)
	})
}

func authFuncWithOptions(secret string, rsaPub *rsa.PublicKey, logger *slog.Logger, options jwtAuthOptions) auth.AuthFunc {
	if logger == nil {
		logger = slog.Default()
	}
	return func(ctx context.Context) (context.Context, error) {
		tokenStr, err := auth.AuthFromMD(ctx, "bearer")
		if err != nil {
			return nil, err
		}

		claims, err := parseAndValidateJWT(ctx, tokenStr, secret, rsaPub, options)

		if err != nil {
			logger.WarnContext(ctx, "gRPC auth failed", "error_type", fmt.Sprintf("%T", err), "error_reason", authFailureReason(err))
			if errors.Is(err, errRevocationStoreUnavailable) {
				return nil, status.Error(codes.Unavailable, "session verification temporarily unavailable")
			}
			if errors.Is(err, errInactiveToken) {
				return nil, status.Error(codes.PermissionDenied, "user account is not active")
			}
			return nil, status.Error(codes.Unauthenticated, "invalid token")
		}

		sub := claims["sub"].(string)
		newCtx := context.WithValue(ctx, userIDKey, sub)
		// Metadata is transport input, not an authenticated identity source.
		// Derive tenant context exclusively from the verified JWT claim.
		tenantID, _ := claims["tenant_id"].(string)
		if tenantID != "" {
			newCtx = context.WithValue(newCtx, tenantIDKey, tenantID)
		}
		sessionID := claims["jti"].(string)
		newCtx = pb.WithProcessingIdentity(newCtx, pb.ProcessingIdentity{
			UserID: sub, SessionID: sessionID, TenantID: tenantID,
		})
		return newCtx, nil
	}
}

func initTracer(ctx context.Context, cfg *config.Config, logger *slog.Logger) (*sdktrace.TracerProvider, error) {
	endpoint := cfg.OTLPEndpoint
	if endpoint == "" {
		endpoint = "tempo:4317"
	}

	var opts []otlptracegrpc.Option
	opts = append(opts, otlptracegrpc.WithEndpoint(endpoint))

	if cfg.OTLPInsecure {
		env := strings.ToLower(strings.TrimSpace(cfg.Environment))
		if env == "production" || env == "staging" {
			return nil, errors.New("OTLP_INSECURE=true is forbidden in production and staging")
		}
		logger.WarnContext(ctx, "OTLP running without TLS — development mode only")
		opts = append(opts, otlptracegrpc.WithInsecure())
	} else {
		opts = append(opts, otlptracegrpc.WithTLSCredentials(credentials.NewTLS(&tls.Config{
			MinVersion: tls.VersionTLS12,
		})))
	}

	exporter, err := newOTLPTraceExporterFunc(ctx, opts...)
	if err != nil {
		return nil, err
	}

	res, err := newOTelResourceFunc(ctx,
		resource.WithAttributes(
			semconv.ServiceNameKey.String("file-processor"),
			attribute.String("environment", cfg.Environment),
		),
	)
	if err != nil {
		return nil, errors.Join(err, exporter.Shutdown(ctx))
	}

	tp := sdktrace.NewTracerProvider(
		sdktrace.WithSpanProcessor(newOTelBatchSpanProcessorFunc(exporter)),
		sdktrace.WithResource(res),
	)
	otel.SetTracerProvider(tp)
	// Register composite propagator so W3C Baggage headers propagate
	// alongside TraceContext across service boundaries (user_id, request_id).
	otel.SetTextMapPropagator(
		propagation.NewCompositeTextMapPropagator(
			propagation.TraceContext{},
			propagation.Baggage{},
		),
	)
	return tp, nil
}
