package main

import (
	"context"
	"crypto/rsa"
	"crypto/tls"
	"crypto/x509"
	"encoding/pem"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/golang-jwt/jwt/v5"
	"github.com/grpc-ecosystem/go-grpc-middleware/v2/interceptors/auth"
	grpc_prometheus "github.com/grpc-ecosystem/go-grpc-prometheus"
	"github.com/prometheus/client_golang/prometheus/promhttp"
	"github.com/redis/go-redis/v9"
	"go.temporal.io/sdk/client"
	"go.temporal.io/sdk/worker"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/credentials"
	"google.golang.org/grpc/health"
	"google.golang.org/grpc/health/grpc_health_v1"
	"google.golang.org/grpc/status"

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
	"github.com/university-ecosystem/file-processor/internal/service"
	"github.com/university-ecosystem/file-processor/internal/workflow"
	"github.com/university-ecosystem/services/pkg/logging"
)

type contextKey string

const (
	userIDKey   contextKey = "user_id"
	tenantIDKey contextKey = "tenant_id"
)

var (
	newJWKSHTTPClientFunc     = newJWKSHTTPClient
	dialTemporalFunc          = client.Dial
	newWorkerFunc             = worker.New
	buildMinIOClientFunc      = workflow.BuildMinIOClient
	newFileActivitiesFunc     = workflow.NewFileActivities
	startTemporalWorkerFunc   = startTemporalWorker
	setupGRPCServerFunc       = setupGRPCServer
	runServersFunc            = runServers
	temporalRetryWaitFunc     = func(duration time.Duration) <-chan time.Time { return time.After(duration) }
	grpcServeFunc             = func(server *grpc.Server, listener net.Listener) error { return server.Serve(listener) }
	metricsListenAndServeFunc = func(server *http.Server) error { return server.ListenAndServe() }
	metricsShutdownFunc       = func(server *http.Server, ctx context.Context) error { return server.Shutdown(ctx) }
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

	defer initializeTracerShutdown(ctx, cfg, logger)()

	c, w, err := startTemporalWorkerFunc(ctx, cfg, logger)
	if err != nil {
		return err
	}
	defer closeTemporalClient(c)
	defer w.Stop()
	logger.InfoContext(ctx, "Temporal Worker started", "queue", "FILE_PROCESSING_TASK_QUEUE")

	grpcSrv, err := setupGRPCServerFunc(ctx, cfg, rsaPublicKey, c, logger, jwtOptions, replayGuard)
	if err != nil {
		logger.ErrorContext(ctx, "Failed to setup gRPC server", "err", err)
		return err
	}

	metricsSrv := newMetricsServer(cfg)

	return runServersFunc(ctx, grpcSrv, metricsSrv, cfg, logger)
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

func initLogger() *slog.Logger {
	return logging.NewJSONLogger(os.Stdout, &slog.HandlerOptions{Level: slog.LevelInfo})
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
		if attempt == maxAttempts {
			break
		}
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

func closeRevocationRedis(ctx context.Context, logger *slog.Logger, client *redis.Client) {
	if err := closeRevocationRedisClientFunc(client); err != nil {
		logger.WarnContext(ctx, "Failed to close session revocation Redis", "err", err)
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
	logger, providedAuthOptions, replayGuard := parseGRPCServerOptions(opts...)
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

	serverOpts, err = addGRPCServerCredentials(cfg, serverOpts)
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
	grpc_prometheus.Register(grpcServer)

	healthServer := health.NewServer()
	grpc_health_v1.RegisterHealthServer(grpcServer, healthServer)
	healthServer.SetServingStatus("", grpc_health_v1.HealthCheckResponse_SERVING)
	healthServer.SetServingStatus("file_processor.v1.FileProcessingService", grpc_health_v1.HealthCheckResponse_SERVING)
	grpcHealthServers.Store(grpcServer, healthServer)

	return grpcServer, nil
}

func parseGRPCServerOptions(opts ...any) (*slog.Logger, *jwtAuthOptions, pb.CapabilityReplayGuard) {
	logger := slog.Default()
	var authOptions *jwtAuthOptions
	var replayGuard pb.CapabilityReplayGuard
	for _, opt := range opts {
		switch value := opt.(type) {
		case *slog.Logger:
			logger = value
		case jwtAuthOptions:
			copy := value
			authOptions = &copy
		case pb.CapabilityReplayGuard:
			replayGuard = value
		}
	}
	return logger, authOptions, replayGuard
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

func addGRPCServerCredentials(cfg *config.Config, serverOpts []grpc.ServerOption) ([]grpc.ServerOption, error) {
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

// newMetricsServer serves the Prometheus scrape endpoint.
func newMetricsServer(cfg *config.Config) *http.Server {
	mux := http.NewServeMux()
	mux.Handle("/metrics", promhttp.Handler())

	return &http.Server{
		Addr:              ":" + cfg.MetricsPort,
		Handler:           otelhttp.NewHandler(mux, "metrics"),
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       15 * time.Second,
		WriteTimeout:      35 * time.Second,
		IdleTimeout:       120 * time.Second,
		MaxHeaderBytes:    1 << 13,
	}
}

// grpcStopTimeout bounds how long shutdown waits for in-flight gRPC calls.
// Health.Watch streams stay open until their client disconnects, so an
// unbounded GracefulStop can block the process indefinitely.
const grpcStopTimeout = 10 * time.Second

// grpcHealthServers tracks the health server attached to each gRPC server so
// shutdown marks probes NOT_SERVING before draining active connections.
var grpcHealthServers sync.Map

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

func runServers(ctx context.Context, grpcSrv *grpc.Server, metricsSrv *http.Server, cfg *config.Config, logger *slog.Logger) error {
	defer grpcHealthServers.Delete(grpcSrv)

	lc := net.ListenConfig{}
	lis, err := lc.Listen(ctx, "tcp", ":"+cfg.GRPCPort)
	if err != nil {
		logger.ErrorContext(ctx, "Failed to listen for gRPC", "err", err)
		return err
	}

	baseCtx, cancelBase := context.WithCancel(context.WithoutCancel(ctx))
	defer cancelBase()
	metricsSrv.BaseContext = func(net.Listener) context.Context { return baseCtx }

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
		logger.InfoContext(ctx, "Metrics Server listening", "addr", ":"+cfg.MetricsPort)
		if err := metricsListenAndServeFunc(metricsSrv); err != nil && !errors.Is(err, http.ErrServerClosed) {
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

	if value, ok := grpcHealthServers.LoadAndDelete(grpcSrv); ok {
		value.(*health.Server).Shutdown()
	}

	logger.InfoContext(ctx, "Shutting down servers...")

	shutdownCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
	defer cancel()
	var shutdownWg sync.WaitGroup
	shutdownWg.Add(2)
	go func() {
		defer shutdownWg.Done()
		stopGRPCServer(grpcSrv, grpcStopTimeout, logger)
	}()
	go func() {
		defer shutdownWg.Done()
		if err := metricsShutdownFunc(metricsSrv, shutdownCtx); err != nil {
			logger.ErrorContext(shutdownCtx, "HTTP Server forced to shutdown", "err", err)
			logCloseError(ctx, logger, "Failed to close HTTP server", metricsSrv.Close)
			cancelBase()
		}
	}()
	shutdownWg.Wait()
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
