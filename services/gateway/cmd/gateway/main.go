package main

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"flag"
	"fmt"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"os/signal"
	"path"
	"strings"
	"sync"
	"syscall"
	"time"

	"log/slog"

	"github.com/gin-contrib/cors"
	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/promhttp"
	"github.com/redis/go-redis/extra/redisprometheus/v9"
	"github.com/redis/go-redis/v9"
	ginprometheus "github.com/zsais/go-gin-prometheus"

	"github.com/getsentry/sentry-go"
	sentrygin "github.com/getsentry/sentry-go/gin"
	"go.opentelemetry.io/contrib/instrumentation/github.com/gin-gonic/gin/otelgin"
	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/exporters/otlp/otlptrace/otlptracegrpc"
	"go.opentelemetry.io/otel/propagation"
	"go.opentelemetry.io/otel/sdk/resource"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"

	// semconv v1.27.0 for standardised OTel attributes.
	semconv "go.opentelemetry.io/otel/semconv/v1.27.0"
	"go.opentelemetry.io/otel/trace"
	"google.golang.org/grpc"
	"google.golang.org/grpc/credentials"
	"google.golang.org/grpc/credentials/insecure"
	grpc_health_v1 "google.golang.org/grpc/health/grpc_health_v1"
	"google.golang.org/grpc/metadata"

	"github.com/quic-go/quic-go"
	"github.com/quic-go/quic-go/http3"
	pb "github.com/university-ecosystem/core/gen/go/file_processor/v1"
	"github.com/university-ecosystem/gateway/internal/config"
	"github.com/university-ecosystem/gateway/internal/handlers"
	"github.com/university-ecosystem/gateway/internal/tlsutil"
	"github.com/university-ecosystem/gateway/middleware"
	"github.com/university-ecosystem/services/pkg/logging"
	"github.com/university-ecosystem/services/pkg/spiffe"
)

var (
	hooksMu sync.RWMutex

	initTracerFunc               = initTracer
	initGRPCFunc                 = initGRPC
	newGRPCClientFunc            = grpc.NewClient
	newSpiffeClientFunc          = spiffe.NewClient
	newSpiffeGRPCCredentialsFunc = func(client *spiffe.Client, expectedServerID string) (credentials.TransportCredentials, error) {
		return client.GRPCClientCredentials(expectedServerID)
	}
	newSpiffeClientTLSConfigFunc = func(client *spiffe.Client, expectedServerID string) (*tls.Config, error) {
		return client.ClientTLSConfig(expectedServerID)
	}
	closeSpiffeClientFunc           = func(client *spiffe.Client) error { return client.Close() }
	closeGRPCConnFunc               = func(conn *grpc.ClientConn) error { return conn.Close() }
	closeRateLimiterFunc            = func(rateLimiter *middleware.RateLimiter) error { return rateLimiter.Close() }
	closeRevocationRedisClientFunc  = func(client *redis.Client) error { return client.Close() }
	setupRouterFunc                 = setupRouter
	setTrustedProxiesFunc           = func(router *gin.Engine, proxies []string) error { return router.SetTrustedProxies(proxies) }
	registerPrometheusCollectorFunc = func(collector prometheus.Collector) error {
		return prometheus.Register(collector)
	}
	newRevocationRedisClientFunc = newHealthyRedisClient
	// redisReconnectPolicy paces the background retries for a Redis that was down
	// at startup; tests shorten it.
	redisReconnectPolicy = middleware.DefaultReconnectPolicy
	// bodyReadPolicy sets the per-request body deadline; tests shorten it.
	bodyReadPolicy          = middleware.DefaultBodyReadPolicy
	optionalAuthHandlerFunc = func(jwtMiddleware *middleware.JWTMiddleware, ctx context.Context) gin.HandlerFunc {
		return jwtMiddleware.Optional(ctx)
	}
	newOTLPTraceExporterFunc = func(ctx context.Context, opts ...otlptracegrpc.Option) (sdktrace.SpanExporter, error) {
		return otlptracegrpc.New(ctx, opts...)
	}
	newOTelResourceFunc = func(ctx context.Context, opts ...resource.Option) (*resource.Resource, error) {
		return resource.New(ctx, opts...)
	}
	listenAndServeH3ServerFunc = func(server *http3.Server) error { return server.ListenAndServe() }
	shutdownH3ServerFunc       = func(server *http3.Server, ctx context.Context) error { return server.Shutdown(ctx) }
	shutdownHTTPServerFunc     = func(server *http.Server, ctx context.Context) error { return server.Shutdown(ctx) }
	metricsListenAddr          = ":9102"
	listenAndServeMetricsFunc  = func(server *http.Server) error { return server.ListenAndServe() }
	shutdownMetricsServerFunc  = func(server *http.Server, ctx context.Context) error { return server.Shutdown(ctx) }
	setupGinPrometheusFunc     = func(router *gin.Engine) {
		if gin.Mode() == gin.TestMode || os.Getenv("GIN_MODE") == "test" || flag.Lookup("test.v") != nil {
			return
		}
		configureGinPrometheus(router)
	}
)

func configureGinPrometheus(router *gin.Engine) {
	p := ginprometheus.NewPrometheus("gin")
	router.Use(p.HandlerFunc())
}

func newMetricsServer(addr string) *http.Server {
	mux := http.NewServeMux()
	mux.Handle("/metrics", promhttp.Handler())
	return &http.Server{
		Addr:              addr,
		Handler:           mux,
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       10 * time.Second,
		WriteTimeout:      10 * time.Second,
		IdleTimeout:       60 * time.Second,
		MaxHeaderBytes:    1 << 13,
	}
}

func callInitTracer(ctx context.Context, cfg *config.Config) (*sdktrace.TracerProvider, error) {
	hooksMu.RLock()
	fn := initTracerFunc
	hooksMu.RUnlock()
	return fn(ctx, cfg)
}

func callInitGRPC(cfg *config.Config, logger *slog.Logger, spiffeClients ...*spiffe.Client) (*grpc.ClientConn, pb.FileProcessingServiceClient, error) {
	hooksMu.RLock()
	fn := initGRPCFunc
	hooksMu.RUnlock()
	return fn(cfg, logger, spiffeClients...)
}

func callNewGRPCClient(target string, opts ...grpc.DialOption) (*grpc.ClientConn, error) {
	hooksMu.RLock()
	fn := newGRPCClientFunc
	hooksMu.RUnlock()
	return fn(target, opts...)
}

func callNewSpiffeClient(ctx context.Context, cfg spiffe.Config, logger *slog.Logger) (*spiffe.Client, error) {
	hooksMu.RLock()
	fn := newSpiffeClientFunc
	hooksMu.RUnlock()
	return fn(ctx, cfg, logger)
}

func callNewSpiffeGRPCCredentials(client *spiffe.Client, expectedServerID string) (credentials.TransportCredentials, error) {
	hooksMu.RLock()
	fn := newSpiffeGRPCCredentialsFunc
	hooksMu.RUnlock()
	return fn(client, expectedServerID)
}

func callNewSpiffeClientTLSConfig(client *spiffe.Client, expectedServerID string) (*tls.Config, error) {
	hooksMu.RLock()
	fn := newSpiffeClientTLSConfigFunc
	hooksMu.RUnlock()
	return fn(client, expectedServerID)
}

func callCloseSpiffeClient(client *spiffe.Client) error {
	hooksMu.RLock()
	fn := closeSpiffeClientFunc
	hooksMu.RUnlock()
	return fn(client)
}

func callCloseGRPCConn(conn *grpc.ClientConn) error {
	hooksMu.RLock()
	fn := closeGRPCConnFunc
	hooksMu.RUnlock()
	return fn(conn)
}

func callCloseRateLimiter(rateLimiter *middleware.RateLimiter) error {
	hooksMu.RLock()
	fn := closeRateLimiterFunc
	hooksMu.RUnlock()
	return fn(rateLimiter)
}

func callCloseRevocationRedisClient(client *redis.Client) error {
	hooksMu.RLock()
	fn := closeRevocationRedisClientFunc
	hooksMu.RUnlock()
	return fn(client)
}

func callSetupRouter(cfg *config.Config, logger *slog.Logger, conn *grpc.ClientConn, client pb.FileProcessingServiceClient, opts ...any) (*gin.Engine, error) {
	hooksMu.RLock()
	fn := setupRouterFunc
	hooksMu.RUnlock()
	return fn(cfg, logger, conn, client, opts...)
}

func callSetTrustedProxies(router *gin.Engine, proxies []string) error {
	hooksMu.RLock()
	fn := setTrustedProxiesFunc
	hooksMu.RUnlock()
	return fn(router, proxies)
}

func configureTrustedProxies(router *gin.Engine, cfg *config.Config) error {
	return callSetTrustedProxies(router, cfg.TrustedProxies)
}

func callRegisterPrometheusCollector(collector prometheus.Collector) error {
	hooksMu.RLock()
	fn := registerPrometheusCollectorFunc
	hooksMu.RUnlock()
	return fn(collector)
}

func callNewRevocationRedisClient(ctx context.Context, urlStr string) (*redis.Client, error) {
	hooksMu.RLock()
	fn := newRevocationRedisClientFunc
	hooksMu.RUnlock()
	return fn(ctx, urlStr)
}

func callOptionalAuthHandler(jwtMiddleware *middleware.JWTMiddleware, ctx context.Context) gin.HandlerFunc {
	hooksMu.RLock()
	fn := optionalAuthHandlerFunc
	hooksMu.RUnlock()
	return fn(jwtMiddleware, ctx)
}

func callNewOTLPTraceExporter(ctx context.Context, opts ...otlptracegrpc.Option) (sdktrace.SpanExporter, error) {
	hooksMu.RLock()
	fn := newOTLPTraceExporterFunc
	hooksMu.RUnlock()
	return fn(ctx, opts...)
}

func callNewOTelResource(ctx context.Context, opts ...resource.Option) (*resource.Resource, error) {
	hooksMu.RLock()
	fn := newOTelResourceFunc
	hooksMu.RUnlock()
	return fn(ctx, opts...)
}

func callListenAndServeH3Server(server *http3.Server) error {
	hooksMu.RLock()
	fn := listenAndServeH3ServerFunc
	hooksMu.RUnlock()
	return fn(server)
}

func callShutdownH3Server(server *http3.Server, ctx context.Context) error {
	hooksMu.RLock()
	fn := shutdownH3ServerFunc
	hooksMu.RUnlock()
	return fn(server, ctx)
}

func callShutdownHTTPServer(server *http.Server, ctx context.Context) error {
	hooksMu.RLock()
	fn := shutdownHTTPServerFunc
	hooksMu.RUnlock()
	return fn(server, ctx)
}

func callMetricsListenAddr() string {
	hooksMu.RLock()
	addr := metricsListenAddr
	hooksMu.RUnlock()
	return addr
}

func callListenAndServeMetricsServer(server *http.Server) error {
	hooksMu.RLock()
	fn := listenAndServeMetricsFunc
	hooksMu.RUnlock()
	return fn(server)
}

func callShutdownMetricsServer(server *http.Server, ctx context.Context) error {
	hooksMu.RLock()
	fn := shutdownMetricsServerFunc
	hooksMu.RUnlock()
	return fn(server, ctx)
}

func callSetupGinPrometheus(router *gin.Engine) {
	hooksMu.RLock()
	fn := setupGinPrometheusFunc
	hooksMu.RUnlock()
	fn(router)
}

// newHealthyRedisClient constructs a dedicated Redis client and verifies the
// connection before it is trusted for session-revocation decisions. The caller
// owns the returned process-lifetime client.
func newHealthyRedisClient(ctx context.Context, redisURL string) (*redis.Client, error) {
	options, err := redis.ParseURL(strings.TrimSpace(redisURL))
	if err != nil {
		return nil, fmt.Errorf("parse revocation Redis URL: %w", err)
	}

	client := redis.NewClient(options)
	pingCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	if err := client.Ping(pingCtx).Err(); err != nil {
		_ = client.Close() //nolint:errcheck
		return nil, fmt.Errorf("connect to revocation Redis: %w", err)
	}
	return client, nil
}

// routerLifecycle owns every resource created while wiring the HTTP router.
// Close is synchronous and idempotent so main cannot exit before Redis pools
// and the rate-limiter cleanup worker have stopped.
type routerLifecycle struct {
	once          sync.Once
	jwtMiddleware *middleware.JWTMiddleware
	rateLimiter   *middleware.RateLimiter
	// revocationMu guards revocationRedisClient and the reconnect goroutine's
	// handle: the client is set at startup or, when Redis was down then, by the
	// reconnect goroutine.
	revocationMu          sync.Mutex
	revocationRedisClient *redis.Client
	stopReconnect         context.CancelFunc
	reconnectWG           sync.WaitGroup
	err                   error
}

func (lifecycle *routerLifecycle) setRevocationClient(client *redis.Client) {
	lifecycle.revocationMu.Lock()
	defer lifecycle.revocationMu.Unlock()
	lifecycle.revocationRedisClient = client
}

// reconnectRevocationRedis keeps trying to reach the revocation Redis that was
// down at startup and installs it into the JWT middleware once it answers, so
// authenticated routes stop failing closed without a restart.
func (lifecycle *routerLifecycle) reconnectRevocationRedis(
	ctx context.Context,
	logger *slog.Logger,
	redisURL string,
	policy middleware.ReconnectPolicy,
) {
	reconnectCtx, cancel := context.WithCancel(ctx)
	lifecycle.revocationMu.Lock()
	lifecycle.stopReconnect = cancel
	lifecycle.reconnectWG.Add(1)
	lifecycle.revocationMu.Unlock()

	go func() {
		defer lifecycle.reconnectWG.Done()
		middleware.ReconnectRedis(reconnectCtx, logger, "revocation", policy,
			func(dialCtx context.Context) (*redis.Client, error) {
				return callNewRevocationRedisClient(dialCtx, redisURL)
			},
			func(client *redis.Client) {
				lifecycle.setRevocationClient(client)
				lifecycle.jwtMiddleware.InstallRevocationClient(reconnectCtx, client)
			})
	}()
}

func (lifecycle *routerLifecycle) Close() error {
	lifecycle.once.Do(func() {
		lifecycle.revocationMu.Lock()
		stopReconnect := lifecycle.stopReconnect
		lifecycle.revocationMu.Unlock()
		if stopReconnect != nil {
			stopReconnect()
		}
		lifecycle.reconnectWG.Wait()
		if lifecycle.jwtMiddleware != nil {
			lifecycle.jwtMiddleware.Wait()
		}
		var closeErrors []error
		if lifecycle.rateLimiter != nil {
			if err := callCloseRateLimiter(lifecycle.rateLimiter); err != nil {
				closeErrors = append(closeErrors, fmt.Errorf("close rate limiter: %w", err))
			}
		}
		lifecycle.revocationMu.Lock()
		revocationClient := lifecycle.revocationRedisClient
		lifecycle.revocationMu.Unlock()
		if revocationClient != nil {
			if err := callCloseRevocationRedisClient(revocationClient); err != nil {
				closeErrors = append(closeErrors, fmt.Errorf("close revocation Redis: %w", err))
			}
		}
		lifecycle.err = errors.Join(closeErrors...)
	})
	return lifecycle.err
}

func main() {
	if err := run(); err != nil {
		os.Exit(1)
	}
}

func run() error {
	// 1. Initialize Logger
	// Migrated from uber-go/zap to log/slog, matching
	// ws-hub and file-processor. Eliminates the EINVAL-on-Sync workaround
	// and unifies structured logging across all three Go services.
	logger := initLogger()
	slog.SetDefault(logger)

	// 2. Load Configuration
	cfg, err := config.Load()
	if err != nil {
		logger.ErrorContext(context.Background(), "Failed to load configuration", "err", err)
		return err
	}

	// 3. Initialize Sentry
	initSentry(cfg, logger)

	// 4. Initialize OpenTelemetry
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	tp, err := callInitTracer(ctx, cfg)
	if err != nil {
		logger.ErrorContext(ctx, "OpenTelemetry initialization failed", "err", err)
	} else {
		defer func() {
			shutdownCtx, shutdownCancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer shutdownCancel()
			if err := tp.Shutdown(shutdownCtx); err != nil {
				logger.ErrorContext(shutdownCtx, "Failed to shutdown tracer provider", "err", err)
			}
		}()
		logger.InfoContext(ctx, "OpenTelemetry initialized")
	}

	// 4.5 Initialize SPIFFE Workload API Client
	spiffeClient, err := callNewSpiffeClient(ctx, spiffe.Config{
		Enabled:     cfg.BackendMTLSEnabled(),
		SocketPath:  cfg.SpiffeEndpointSocket,
		TrustDomain: cfg.SpiffeTrustDomain,
		MySpiffeID:  cfg.SpiffeMyID,
	}, logger)
	if err != nil {
		logger.ErrorContext(ctx, "SPIFFE initialization failed", "err", err)
		if cfg.BackendMTLSEnabled() {
			return err
		}
	} else if cfg.BackendMTLSEnabled() && spiffeClient == nil {
		logger.ErrorContext(ctx, "SPIFFE is enabled but client initialization returned nil")
		return errors.New("SPIFFE is enabled but client initialization returned nil")
	} else if spiffeClient != nil {
		defer func() {
			if err := callCloseSpiffeClient(spiffeClient); err != nil {
				logger.WarnContext(ctx, "Failed to close SPIFFE client", "err", err)
			}
		}()
	}

	// 5. Initialize gRPC connection to File Processor, if this deployment has one.
	var grpcConn *grpc.ClientConn
	var fileClient pb.FileProcessingServiceClient
	if !cfg.FileProcessingDisabled {
		grpcConn, fileClient, err = callInitGRPC(cfg, logger, spiffeClient)
		if err != nil {
			logger.ErrorContext(ctx, "gRPC initialization failed", "err", err)
			return err
		}
		defer func() {
			if err := callCloseGRPCConn(grpcConn); err != nil {
				logger.ErrorContext(ctx, "Failed to close gRPC connection", "err", err)
			}
		}()
	}

	// 6. Setup Router & Middleware
	routerLifecycle := &routerLifecycle{}
	router, err := callSetupRouter(cfg, logger, grpcConn, fileClient, spiffeClient, ctx, routerLifecycle)
	if err != nil {
		logger.ErrorContext(ctx, "Router setup failed", "err", err)
		return err
	}
	defer func() {
		cancel()
		if err := routerLifecycle.Close(); err != nil {
			logger.WarnContext(context.Background(), "Failed to close router resources", "err", err)
		}
	}()

	// 7. Start Server
	return runServer(cfg, router, logger)
}

func initLogger() *slog.Logger {
	return logging.NewJSONLogger(os.Stdout, &slog.HandlerOptions{Level: slog.LevelInfo}).With("service", "gateway")
}

func initSentry(cfg *config.Config, logger *slog.Logger) {
	if cfg.SentryDSN == "" {
		return
	}
	err := sentry.Init(sentry.ClientOptions{
		Dsn:         cfg.SentryDSN,
		Environment: cfg.Environment,
		Release:     cfg.AppVersion,
		// Configurable via SENTRY_TRACES_SAMPLE_RATE env var.
		// Default 1.0 (100%) for dev; recommend 0.1 (10%) for production.
		TracesSampleRate: cfg.SentryTracesSampleRate,
		// A panic with a string is a message: without this it has no stack.
		AttachStacktrace: true,
		// The request an event describes carries the typed search text.
		BeforeSend:            middleware.ScrubSentryEvent,
		BeforeSendTransaction: middleware.ScrubSentryEvent,
	})
	if err != nil {
		logger.ErrorContext(context.Background(), "Sentry initialization failed", "err", err)
		return
	}
	logger.InfoContext(context.Background(), "Sentry initialized", "environment", cfg.Environment)
}

func initGRPC(cfg *config.Config, logger *slog.Logger, spiffeClients ...*spiffe.Client) (*grpc.ClientConn, pb.FileProcessingServiceClient, error) {
	var spiffeClient *spiffe.Client
	if len(spiffeClients) > 0 {
		spiffeClient = spiffeClients[0]
	}
	var grpcCreds grpc.DialOption
	if cfg.SpiffeEnabled {
		if spiffeClient == nil {
			logger.ErrorContext(context.Background(), "SPIFFE is enabled but spiffeClient is nil")
			return nil, nil, http.ErrServerClosed
		}
		creds, err := callNewSpiffeGRPCCredentials(spiffeClient, cfg.FileProcessorSpiffeID)
		if err != nil {
			logger.ErrorContext(context.Background(), "Failed to create SPIFFE gRPC credentials", "err", err)
			return nil, nil, err
		}
		grpcCreds = grpc.WithTransportCredentials(creds)
	} else if cfg.GrpcUseTLS {
		if cfg.GRPCCAFile != "" || cfg.GRPCClientCertFile != "" || cfg.GRPCClientKeyFile != "" || cfg.GRPCServerName != "" {
			creds, err := conventionalGRPCClientCredentials(cfg)
			if err != nil {
				return nil, nil, err
			}
			grpcCreds = grpc.WithTransportCredentials(creds)
		} else {
			grpcCreds = grpc.WithTransportCredentials(credentials.NewClientTLSFromCert(nil, ""))
		}
	} else {
		grpcCreds = grpc.WithTransportCredentials(insecure.NewCredentials())
	}

	// Set a default 30s per-RPC timeout via service config.  grpc.NewClient
	// is lazy (no blocking dial), but RPCs without a deadline can hang indefinitely if
	// file-processor is unresponsive.  30s matches the gateway ResponseHeaderTimeout.
	// Propagate outbound W3C traceparent/baggage to file-processor gRPC spans.
	grpcConn, err := callNewGRPCClient(cfg.FileProcessorAddr, grpcCreds,
		grpc.WithUnaryInterceptor(otelGRPCUnaryClientInterceptor()),
		grpc.WithDefaultServiceConfig(`{"methodConfig":[{"name":[{}],"timeout":"30s"}]}`),
	)
	if err != nil {
		logger.ErrorContext(context.Background(), "Failed to initialize File Processor gRPC transport", "err", err)
		return nil, nil, err
	}
	logger.InfoContext(context.Background(), "Initialized File Processor gRPC client", "addr", cfg.FileProcessorAddr)

	return grpcConn, pb.NewFileProcessingServiceClient(grpcConn), nil
}

func conventionalGRPCClientCredentials(cfg *config.Config) (credentials.TransportCredentials, error) {
	tlsConfig, err := conventionalGRPCClientTLSConfig(cfg)
	if err != nil {
		return nil, err
	}
	return credentials.NewTLS(tlsConfig), nil
}

func conventionalGRPCClientTLSConfig(cfg *config.Config) (*tls.Config, error) {
	caPEM, err := os.ReadFile(cfg.GRPCCAFile)
	if err != nil {
		return nil, fmt.Errorf("read gRPC client CA: %w", err)
	}
	roots := x509.NewCertPool()
	if !roots.AppendCertsFromPEM(caPEM) {
		return nil, errors.New("parse gRPC client CA: no certificates found")
	}
	certificate, err := tls.LoadX509KeyPair(cfg.GRPCClientCertFile, cfg.GRPCClientKeyFile)
	if err != nil {
		return nil, fmt.Errorf("load gRPC client certificate: %w", err)
	}
	if err := validateConventionalClientCertificate(certificate, cfg.GRPCClientIdentityURI, time.Now()); err != nil {
		return nil, err
	}
	return &tls.Config{
		MinVersion:   tls.VersionTLS13,
		RootCAs:      roots,
		Certificates: []tls.Certificate{certificate},
		ServerName:   cfg.GRPCServerName,
	}, nil
}

func validateConventionalClientCertificate(certificate tls.Certificate, expectedIdentity string, now time.Time) error {
	if err := config.ValidateGRPCClientIdentityURI(expectedIdentity); err != nil {
		return err
	}
	var leaf *x509.Certificate
	leafCount := 0
	for index, rawCertificate := range certificate.Certificate {
		parsed, err := x509.ParseCertificate(rawCertificate)
		if err != nil {
			return fmt.Errorf("parse gRPC client certificate chain: %w", err)
		}
		if !parsed.IsCA {
			leafCount++
			leaf = parsed
			if index != 0 {
				return errors.New("gRPC client certificate leaf must be first in the chain")
			}
		}
	}
	if leafCount != 1 || leaf == nil {
		return errors.New("gRPC client certificate must contain exactly one non-CA leaf")
	}
	if now.Before(leaf.NotBefore) || now.After(leaf.NotAfter) {
		return errors.New("gRPC client certificate is outside its validity period")
	}
	if len(leaf.ExtKeyUsage) != 1 || leaf.ExtKeyUsage[0] != x509.ExtKeyUsageClientAuth || len(leaf.UnknownExtKeyUsage) != 0 {
		return errors.New("gRPC client certificate must be clientAuth-only")
	}
	if len(leaf.URIs) != 1 || leaf.URIs[0].String() != expectedIdentity {
		return errors.New("gRPC client certificate must contain exactly the configured URI SAN")
	}
	return nil
}

func isPublicPasswordRecoveryRoute(subPath, method string) bool {
	if method != http.MethodPost {
		return false
	}

	switch subPath {
	case "/password/forgot", "/password/reset":
		return true
	default:
		return false
	}
}

// isPublicCSPReportRoute admits the browser's own violation report. Browsers send it
// without an application token, including from signed-out pages such as password reset,
// so requiring a JWT here would drop those reports before the backend sees them.
func isPublicCSPReportRoute(subPath, method string) bool {
	return method == http.MethodPost && subPath == "/csp-report"
}

// isPublicReadRoute matches only backend-verified anonymous GET/HEAD endpoints
// without weakening any protected sibling or mutation route.
func isPublicReadRoute(subPath, method string) bool {
	if method != http.MethodGet && method != http.MethodHead {
		return false
	}
	switch subPath {
	case "/news", "/groups", "/stories", "/schedule/ics", "/push/vapid-public-key":
		return true
	}
	if rest, ok := strings.CutPrefix(subPath, "/news/"); ok {
		return isSinglePathSegment(rest) || isNewsInteractionsSubPath(rest)
	}
	// Only a group's timetable is public: its sibling routes name no group and
	// answer a signed-in account.
	if rest, ok := strings.CutPrefix(subPath, "/schedule/"); ok {
		return uuid.Validate(rest) == nil
	}
	return false
}

func isSinglePathSegment(rest string) bool {
	return rest != "" && !strings.Contains(rest, "/")
}

func isNewsInteractionsSubPath(rest string) bool {
	id, ok := strings.CutSuffix(rest, "/interactions")
	return ok && isSinglePathSegment(id)
}

// configureJWKSBackendTLS presents the SPIFFE client identity only when the JWKS
// endpoint is the internal backend origin. Public JWKS URLs keep ordinary
// certificate verification because the internal trust bundle does not sign them.
func configureJWKSBackendTLS(m *middleware.JWTMiddleware, cfg *config.Config, backendTLS *tls.Config) {
	if backendTLS == nil || !sameOrigin(cfg.JWKSEndpoint, cfg.BackendURL) {
		return
	}
	m.SetJWKSTLSConfig(backendTLS)
}

// sameOrigin compares the scheme and host, the origin components that decide
// where a SPIFFE client certificate may be presented.
func sameOrigin(endpoint, backend string) bool {
	left, err := url.Parse(endpoint)
	if err != nil || left.Host == "" {
		return false
	}
	right, err := url.Parse(backend)
	if err != nil || right.Host == "" {
		return false
	}
	return strings.EqualFold(left.Scheme, right.Scheme) && strings.EqualFold(left.Host, right.Host)
}

//nolint:gocognit,cyclop
func setupRouter(cfg *config.Config, logger *slog.Logger, grpcConn *grpc.ClientConn, fileClient pb.FileProcessingServiceClient, opts ...any) (*gin.Engine, error) {
	ctx := context.Background()
	var spiffeClient *spiffe.Client
	var lifecycle *routerLifecycle

	for _, opt := range opts {
		switch v := opt.(type) {
		case context.Context:
			ctx = v
		case *spiffe.Client:
			spiffeClient = v
		case *routerLifecycle:
			lifecycle = v
		}
	}
	ownedLifecycle := lifecycle == nil
	if lifecycle == nil {
		lifecycle = &routerLifecycle{}
	}
	setupComplete := false
	defer func() {
		if !setupComplete {
			_ = lifecycle.Close() //nolint:errcheck
		}
	}()

	gin.SetMode(gin.ReleaseMode)
	router := gin.New()

	// Trust forwarded client IPs only from operator-configured proxy addresses.
	// An empty list disables X-Forwarded-For/X-Real-IP trust; broad private
	// ranges would let sibling containers forge client identities directly.
	if err := configureTrustedProxies(router, cfg); err != nil {
		logger.ErrorContext(ctx, "Failed to set trusted proxies", "err", err)
		return nil, fmt.Errorf("configure trusted proxies: %w", err)
	}

	// Recovery is first so that it covers every later handler; otelgin provides
	// trace-correlated request logging via OpenTelemetry. gin's own recovery is
	// not used: it prints the request head and turns a response that was cut off
	// into a complete one.
	router.Use(middleware.Recovery(logger))
	router.Use(middleware.BodyReadDeadline(bodyReadPolicy, logger))

	if cfg.SentryDSN != "" {
		router.Use(sentrygin.New(sentrygin.Options{Repanic: true}))
		router.Use(middleware.SentryRoute())
	}
	router.Use(otelgin.Middleware("gateway"))
	router.Use(middleware.SearchTextSpan())

	if cfg.H3Enabled {
		router.Use(middleware.AltSvcMiddleware(cfg.H3Port, cfg.H3AltSvcMaxAge))
	}

	router.Use(cors.New(cors.Config{
		AllowOrigins: cfg.AllowedOrigins,
		AllowMethods: []string{"GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"},
		AllowHeaders: []string{
			"Origin",
			"Content-Type",
			"Authorization",
			"X-Request-ID",
			"X-CSRF-Token",
			"X-Requested-With",
			"X-Tenant-ID",
			"X-Profile-Cache-Envelope",
			pb.ProcessingCapabilityHeader,
		},
		ExposeHeaders:    []string{"X-Request-ID", "X-RateLimit-Remaining"},
		AllowCredentials: true,
		MaxAge:           1 * time.Hour,
	}))

	// Proxy configuration
	backendURL, err := url.Parse(cfg.BackendURL)
	if err != nil {
		logger.ErrorContext(ctx, "Invalid backend URL", "err", err, "url", cfg.BackendURL)
		return nil, err
	}
	proxy := httputil.NewSingleHostReverseProxy(backendURL)
	proxyTransport := newBaseProxyTransport()
	// backendMTLSTLS is reused by the JWKS refresher for the same internal origin.
	var backendMTLSTLS *tls.Config
	if cfg.BackendMTLSEnabled() {
		if spiffeClient == nil {
			logger.ErrorContext(ctx, "SPIFFE is enabled but spiffeClient is nil")
			return nil, http.ErrServerClosed
		}
		tlsCfg, err := callNewSpiffeClientTLSConfig(spiffeClient, cfg.BackendSpiffeID)
		if err != nil {
			logger.ErrorContext(ctx, "Failed to build SPIFFE client TLS config for backend proxy", "err", err)
			return nil, err
		}
		proxyTransport.TLSClientConfig = tlsCfg
		backendMTLSTLS = tlsCfg
	}
	proxy.Transport = &otelProxyTransport{base: proxyTransport}
	proxy.ErrorHandler = func(w http.ResponseWriter, r *http.Request, err error) {
		logger.ErrorContext(r.Context(), "Proxy error", "error_type", fmt.Sprintf("%T", err), "error_reason", proxyErrorReason(err))
		w.WriteHeader(http.StatusBadGateway)
	}
	reportCutOffAnswers(proxy, logger, "Proxy answer cut off")
	wsHubURL, err := url.Parse(cfg.WsHubURL)
	if err != nil {
		logger.ErrorContext(ctx, "Invalid ws-hub URL", "err", err, "url", cfg.WsHubURL)
		return nil, err
	}
	wsProxyTransport, err := buildWSProxyTransport(ctx, cfg, wsHubURL, spiffeClient, logger)
	if err != nil {
		return nil, err
	}

	// Validate authentication prerequisites before opening Redis pools. A blank
	// revocation URL must never fall back to the rate-limit database: doing so
	// can make a healthy DB 3 silently miss canonical DB-0 tombstones.
	if len(strings.TrimSpace(cfg.JWTSecret)) < 32 {
		logger.ErrorContext(ctx, "JWT_SECRET must be set and at least 32 characters.")
		return nil, http.ErrServerClosed
	}
	revocationRedisURL := strings.TrimSpace(cfg.RevocationRedisURL)
	if revocationRedisURL == "" {
		return nil, errors.New("REVOCATION_REDIS_URL must be set explicitly")
	}

	// Rate Limiter
	rateLimitRedisURL := strings.TrimSpace(cfg.RedisURL)
	rateLimiter, err := middleware.NewRateLimiter(ctx, rateLimitRedisURL, cfg.RateLimitRPS, cfg.RateLimitBurst)
	registerRateLimitMetrics := func(client *redis.Client) {
		collector := redisprometheus.NewCollector("gateway", "redis", client)
		if err := callRegisterPrometheusCollector(collector); err != nil {
			logger.WarnContext(ctx, "Failed to register Redis metrics collector", "err", err)
		}
	}
	if err != nil {
		rateLimiter = middleware.NewFallbackRateLimiter()
		logger.WarnContext(
			ctx,
			"Rate-limit Redis unavailable; using bounded in-memory rate limiting until it reconnects",
			"err", err,
			"fallback_limit", 3,
			"fallback_window_seconds", 60,
		)
		if recoverErr := rateLimiter.RecoverRedis(ctx, logger, rateLimitRedisURL, cfg.RateLimitRPS, cfg.RateLimitBurst, redisReconnectPolicy, registerRateLimitMetrics); recoverErr != nil {
			logger.ErrorContext(ctx, "Rate-limit Redis URL is invalid; the in-memory fallback stays in force",
				"error_type", fmt.Sprintf("%T", recoverErr))
		}
	} else {
		registerRateLimitMetrics(rateLimiter.GetClient())
	}
	lifecycle.rateLimiter = rateLimiter
	router.Use(rateLimiter.Middleware(ctx))
	router.Use(func(c *gin.Context) {
		if hasUnsafeRequestPath(c.Request.URL) {
			c.AbortWithStatusJSON(http.StatusNotFound, gin.H{"error": "endpoint not found"})
			return
		}
		c.Next()
	})

	// Prometheus
	callSetupGinPrometheus(router)

	// Admin/Metrics separation
	public := router.Group("/")
	public.GET("/health", handlers.HealthHandler)
	public.GET("/health/live", handlers.HealthHandler)
	// A gateway that started while Redis was down keeps serving, but only
	// throttled (rate limiting) or fail-closed (authentication). Readiness
	// reports that until the background reconnect succeeds.
	readinessChecks := []handlers.ReadinessCheck{
		{Name: "rate_limit_redis", Ready: func() bool { return !rateLimiter.Degraded() }},
		{Name: "revocation_redis", Ready: func() bool {
			return lifecycle.jwtMiddleware != nil && lifecycle.jwtMiddleware.RevocationStoreAvailable()
		}},
	}
	public.Use(handlers.ReadinessGate("/health/ready", readinessChecks...))
	switch {
	case cfg.FileProcessingDisabled:
		public.GET("/health/ready", handlers.ReadinessWithoutFileProcessorHandler())
	case grpcConn == nil:
		public.GET("/health/ready", handlers.ReadinessHandler(nil, 2*time.Second))
	default:
		public.GET("/health/ready", handlers.ReadinessHandler(grpc_health_v1.NewHealthClient(grpcConn), 2*time.Second))
	}

	// JWT. Revocation always gets its own client, even when an operator points
	// both URLs at the same Redis endpoint. Authentication never owns or reuses
	// the rate-limit pool.
	revocationRedisClient, err := callNewRevocationRedisClient(ctx, revocationRedisURL)
	revocationUnavailable := err != nil
	if revocationUnavailable {
		revocationRedisClient = nil
		logger.ErrorContext(
			ctx,
			"Session revocation Redis unavailable; protected authentication fails closed until it reconnects",
			"err", err,
		)
	} else {
		lifecycle.setRevocationClient(revocationRedisClient)
	}
	jwtAudience := strings.TrimSpace(cfg.JWTAudience)
	if jwtAudience == "" {
		// Config.Load rejects blanks in production. Directly constructed configs
		// used by embedded callers and tests still receive the secure default.
		jwtAudience = middleware.DefaultJWTAudience
	}
	jwtIssuer := strings.TrimSpace(cfg.JWTIssuer)
	if jwtIssuer == "" {
		// Config.Load rejects a missing release issuer; this default preserves
		// directly constructed development configs used by embedded callers.
		jwtIssuer = middleware.DefaultJWTIssuer
	}
	jwtMiddleware := middleware.NewJWTMiddlewareWithConfigAndIssuer(cfg.JWTSecret, cfg.JWKSPublicKeyPEM, revocationRedisClient, middleware.DefaultL1CacheConfig(), jwtAudience, jwtIssuer)
	lifecycle.jwtMiddleware = jwtMiddleware
	// Pre-populate L1 cache from Redis to avoid cold-start thundering herd.
	jwtMiddleware.WarmL1Cache(ctx)
	jwtMiddleware.ListenForRevocations(ctx)
	if revocationUnavailable {
		lifecycle.reconnectRevocationRedis(ctx, logger, revocationRedisURL, redisReconnectPolicy)
	}
	// Start JWKS hot-reload if endpoint is configured.
	configureJWKSBackendTLS(jwtMiddleware, cfg, backendMTLSTLS)
	if cfg.JWKSEndpoint != "" {
		interval := time.Duration(cfg.JWKSRefreshInterval) * time.Second
		jwtMiddleware.StartJWKSRefresher(ctx, cfg.JWKSEndpoint, interval, logger)
		logger.InfoContext(ctx, "JWKS hot-reload enabled", "endpoint", cfg.JWKSEndpoint, "interval", interval)
	}

	internalSecret := []byte(cfg.InternalHMACSecret)
	proxyFn := handlers.ProxyHandler(proxy, internalSecret)

	// ws-hub Reverse Proxy configuration (handles /ws and /ws/*; WebTransport
	// runs over HTTP/3 QUIC directly on ws-hub:8443/wt rather than HTTP/1.1).
	wsProxy := httputil.NewSingleHostReverseProxy(wsHubURL)
	wsProxy.Transport = wsProxyTransport
	wsProxy.ErrorHandler = func(w http.ResponseWriter, r *http.Request, err error) {
		logger.ErrorContext(r.Context(), "WS Hub Proxy error", "error_type", fmt.Sprintf("%T", err), "error_reason", proxyErrorReason(err))
		w.WriteHeader(http.StatusBadGateway)
	}
	reportCutOffAnswers(wsProxy, logger, "WS Hub Proxy answer cut off")
	wsProxyFn := handlers.ProxyHandler(wsProxy, internalSecret)
	validateAuthFn := jwtMiddleware.Validate(ctx)
	optionalAuthFn := jwtMiddleware.Optional(ctx)
	publicOptionalAuthFn := callOptionalAuthHandler(jwtMiddleware, ctx)
	authenticatedRateLimitFn := rateLimiter.AuthenticatedMiddleware(ctx)
	wsPathProxyFn := func(c *gin.Context) {
		// Gin does not permit a static /ws/ticket route beside /ws/*path. Keep
		// the wildcard but dispatch only the exact ticket path to the authenticated
		// backend; every other /ws/* route remains owned by ws-hub.
		if c.Param("path") == "/ticket" {
			validateAuthFn(c)
			if c.IsAborted() {
				return
			}
			authenticatedRateLimitFn(c)
			if c.IsAborted() {
				return
			}
			proxyFn(c)
			return
		}
		wsProxyFn(c)
	}

	// Register WebSocket reverse proxy routes
	router.Any("/ws", wsProxyFn)
	router.Any("/ws/*path", wsPathProxyFn)

	// All API routes under a single wildcard to avoid gin tree conflicts.
	// Auth logic is handled inside the handler based on path prefix.
	var fileFn gin.HandlerFunc
	if cfg.FileProcessingDisabled {
		fileFn = handlers.ProxyWithoutFileHandler(proxy, internalSecret)
	} else {
		fileFn = handlers.ProxyOrFileHandler(
			proxy,
			internalSecret,
			grpcConn,
			fileClient,
			logger,
			[]byte(strings.TrimSpace(cfg.FileProcessingCapabilitySecret)),
		)
	}
	api := router.Group("/api")
	{
		api.Any("/v1/*path", func(c *gin.Context) {
			subPath := c.Param("path")
			if (subPath == "/campus/config" && c.Request.Method == http.MethodGet) ||
				strings.HasPrefix(subPath, "/auth/") || isPublicPasswordRecoveryRoute(subPath, c.Request.Method) ||
				isPublicCSPReportRoute(subPath, c.Request.Method) ||
				isPublicReadRoute(subPath, c.Request.Method) ||
				(strings.HasPrefix(subPath, "/img/") &&
					(c.Request.Method == http.MethodGet || c.Request.Method == http.MethodHead)) {
				// Auth routes, public catalog/schedule/news/VAPID reads, and the
				// campus config read use optional JWT. Public media reads also use
				// optional JWT so browser image tags can reach the backend proxy.
				optionalAuthFn(c)
			} else {
				// All other v1 routes: require JWT
				validateAuthFn(c)
			}
			if c.IsAborted() {
				return
			}
			authenticatedRateLimitFn(c)
			if c.IsAborted() {
				return
			}
			fileFn(c)
		})
		api.Any("/admin/*path", func(c *gin.Context) {
			validateAuthFn(c)
			if c.IsAborted() {
				return
			}
			authenticatedRateLimitFn(c)
			if c.IsAborted() {
				return
			}
			proxyFn(c)
		})
		api.Any("/public/*path", func(c *gin.Context) {
			publicOptionalAuthFn(c)
			if c.IsAborted() {
				return
			}
			authenticatedRateLimitFn(c)
			if c.IsAborted() {
				return
			}
			proxyFn(c)
		})
	}

	router.NoRoute(func(c *gin.Context) {
		if isBlockedNoRoutePath(c.Request.URL.Path) {
			c.JSON(http.StatusNotFound, gin.H{"error": "endpoint not found"})
			return
		}
		proxyFn(c)
	})

	if ownedLifecycle {
		context.AfterFunc(ctx, func() {
			_ = lifecycle.Close() //nolint:errcheck
		})
	}
	setupComplete = true
	return router, nil
}

func buildWSProxyTransport(ctx context.Context, cfg *config.Config, wsHubURL *url.URL, spiffeClient *spiffe.Client, logger *slog.Logger) (*http.Transport, error) {
	wsProxyTransport := newBaseProxyTransport()
	if cfg.SpiffeEnabled && wsHubURL.Scheme == "https" {
		wsTLS, err := callNewSpiffeClientTLSConfig(spiffeClient, cfg.WsHubSpiffeID)
		if err != nil {
			logger.ErrorContext(ctx, "Failed to build SPIFFE client TLS config for ws-hub proxy", "err", err)
			return nil, err
		}
		wsProxyTransport.TLSClientConfig = wsTLS
	}
	return wsProxyTransport, nil
}

func newBaseProxyTransport() *http.Transport {
	return &http.Transport{
		DialContext: (&net.Dialer{
			Timeout:   5 * time.Second,
			KeepAlive: 30 * time.Second,
		}).DialContext,
		ResponseHeaderTimeout: 30 * time.Second,
		IdleConnTimeout:       90 * time.Second,
		MaxIdleConns:          200,
		MaxIdleConnsPerHost:   50,
		TLSHandshakeTimeout:   10 * time.Second,
	}
}

type otelProxyTransport struct {
	base http.RoundTripper
}

func (t *otelProxyTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	spanCtx, span := otel.Tracer("gateway").Start(
		req.Context(),
		"HTTP "+req.Method,
		trace.WithSpanKind(trace.SpanKindClient),
	)
	defer span.End()

	outReq := req.Clone(spanCtx)
	otel.GetTextMapPropagator().Inject(spanCtx, propagation.HeaderCarrier(outReq.Header))
	return t.base.RoundTrip(outReq)
}

type grpcMetadataCarrier metadata.MD

func (c grpcMetadataCarrier) Get(key string) string {
	values := metadata.MD(c).Get(key)
	if len(values) == 0 {
		return ""
	}
	return values[0]
}

func (c grpcMetadataCarrier) Set(key, value string) {
	metadata.MD(c).Set(key, value)
}

func (c grpcMetadataCarrier) Keys() []string {
	keys := make([]string, 0, len(c))
	for k := range c {
		keys = append(keys, k)
	}
	return keys
}

func otelGRPCUnaryClientInterceptor() grpc.UnaryClientInterceptor {
	return func(
		ctx context.Context,
		method string,
		req, reply any,
		cc *grpc.ClientConn,
		invoker grpc.UnaryInvoker,
		opts ...grpc.CallOption,
	) error {
		spanCtx, span := otel.Tracer("gateway").Start(ctx, method, trace.WithSpanKind(trace.SpanKindClient))
		defer span.End()

		md, _ := metadata.FromOutgoingContext(spanCtx)
		outMD := md.Copy()
		otel.GetTextMapPropagator().Inject(spanCtx, grpcMetadataCarrier(outMD))
		outCtx := metadata.NewOutgoingContext(spanCtx, outMD)
		return invoker(outCtx, method, req, reply, cc, opts...)
	}
}

func hasUnsafePathValue(p string) bool {
	if middleware.HasUnsafePathSegments(p) {
		return true
	}
	lower := strings.ToLower(p)
	return strings.Contains(lower, "%2e") || strings.Contains(lower, "%2f") || strings.Contains(lower, "%5c") || strings.Contains(lower, "%00")
}

func hasUnsafeRequestPath(u *url.URL) bool {
	if u == nil || hasUnsafePathValue(u.Path) {
		return true
	}
	return u.RawPath != "" && hasUnsafePathValue(u.RawPath)
}

func isBlockedNoRoutePath(rawPath string) bool {
	cleaned := strings.ToLower(path.Clean(rawPath))
	return cleaned == "/graphql" ||
		strings.HasPrefix(cleaned, "/graphql/") ||
		cleaned == "/api" ||
		strings.HasPrefix(cleaned, "/api/") ||
		cleaned == "/health" ||
		strings.HasPrefix(cleaned, "/health/") ||
		cleaned == "/readiness" ||
		strings.HasPrefix(cleaned, "/readiness/") ||
		cleaned == "/metrics" ||
		strings.HasPrefix(cleaned, "/metrics/")
}

func startH3Server(wg *sync.WaitGroup, cfg *config.Config, router *gin.Engine, logger *slog.Logger) *http3.Server {
	if !cfg.H3Enabled {
		return nil
	}
	tlsConfig, err := prepareTLSConfig(cfg, logger)
	if err != nil {
		logger.ErrorContext(context.Background(), "Failed to prepare TLS config for HTTP/3 listener", "err", err)
		return nil
	}
	h3Addr := ":" + cfg.H3Port
	// The reverse proxy breaks off a response whose backend body stopped half way
	// only for a request of a net/http server. quic-go resets the stream on
	// http.ErrAbortHandler just the same but marks its requests with its own key,
	// so without this one the client would take that half for the whole.
	abortsLikeHTTP := &http.Server{ReadHeaderTimeout: 5 * time.Second}
	h3Server := &http3.Server{
		Addr:            h3Addr,
		Handler:         router,
		TLSConfig:       http3.ConfigureTLSConfig(tlsConfig),
		EnableDatagrams: true,
		ConnContext: func(ctx context.Context, _ *quic.Conn) context.Context {
			return context.WithValue(ctx, http.ServerContextKey, abortsLikeHTTP)
		},
	}
	wg.Add(1)
	go func() {
		defer wg.Done()
		logger.InfoContext(context.Background(), "Starting HTTP/3 QUIC listener", "addr", h3Addr)
		if err := callListenAndServeH3Server(h3Server); err != nil && !errors.Is(err, http.ErrServerClosed) {
			logger.ErrorContext(context.Background(), "HTTP/3 QUIC listener error", "err", err)
		}
	}()
	return h3Server
}

func startMetricsServer(wg *sync.WaitGroup, logger *slog.Logger) *http.Server {
	metricsSrv := newMetricsServer(callMetricsListenAddr())
	wg.Add(1)
	go func() {
		defer wg.Done()
		if err := callListenAndServeMetricsServer(metricsSrv); err != nil && !errors.Is(err, http.ErrServerClosed) {
			logger.ErrorContext(context.Background(), "Metrics server error", "err", err)
		}
	}()
	return metricsSrv
}

func shutdownManagedServers(shutdownCtx context.Context, logger *slog.Logger, srv, metricsSrv *http.Server, h3Server *http3.Server) {
	if h3Server != nil {
		if err := callShutdownH3Server(h3Server, shutdownCtx); err != nil {
			logger.ErrorContext(shutdownCtx, "HTTP/3 server forced to shutdown", "err", err)
		}
	}
	if err := callShutdownHTTPServer(srv, shutdownCtx); err != nil {
		logger.ErrorContext(shutdownCtx, "Server forced to shutdown", "err", err)
	}
	if err := callShutdownMetricsServer(metricsSrv, shutdownCtx); err != nil {
		logger.ErrorContext(shutdownCtx, "Metrics server forced to shutdown", "err", err)
	}
}

// newAPIServer builds the public listener. ReadTimeout stays zero on purpose:
// it would bound the whole request, so a 15 s value turned slow uplinks into 502s
// for 15 MB chat attachments. middleware.BodyReadDeadline sets the body deadline
// per request from the declared length, and ReadHeaderTimeout bounds the header
// phase.
func newAPIServer(addr string, handler http.Handler) *http.Server {
	return &http.Server{
		Addr:              addr,
		Handler:           handler,
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       0,
		// FIX-WS-01: WriteTimeout must be 0 (disabled) because this gateway proxies
		// long-lived WebSocket connections. A non-zero WriteTimeout causes net/http to
		// close the underlying TCP connection once the deadline fires, immediately
		// terminating all active WebSocket upgrades. The proxy's own
		// ResponseHeaderTimeout (30s) already guards against slow upstream headers on
		// plain HTTP requests; WebSocket frames are handled at the application layer.
		WriteTimeout:   0,
		IdleTimeout:    120 * time.Second,
		MaxHeaderBytes: 1 << 13,
	}
}

func runServer(cfg *config.Config, router *gin.Engine, logger *slog.Logger, signalChannels ...chan os.Signal) error {
	addr := ":" + cfg.Port
	srv := newAPIServer(addr, router)

	var serverWG sync.WaitGroup
	metricsSrv := startMetricsServer(&serverWG, logger)
	h3Server := startH3Server(&serverWG, cfg, router, logger)

	// Replace os.Exit(1) with channel-based error propagation so that
	// all defers in main() execute (OTEL flush, gRPC close, Sentry drain).
	// os.Exit bypasses defers in ALL goroutines — traces and error reports are lost.
	serverErr := make(chan error, 1)
	serverWG.Add(1)
	go func() {
		defer serverWG.Done()
		logger.InfoContext(context.Background(), "Starting API Gateway", "addr", addr, "backend", cfg.BackendURL)
		if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			logger.ErrorContext(context.Background(), "HTTP server error", "err", err)
			serverErr <- err
		}
	}()

	quit := make(chan os.Signal, 1)
	if len(signalChannels) > 0 {
		quit = signalChannels[0]
	} else {
		signal.Notify(quit, syscall.SIGINT, syscall.SIGTERM)
		defer signal.Stop(quit)
	}
	var runErr error
	select {
	case <-quit:
	case err := <-serverErr:
		logger.ErrorContext(context.Background(), "Server startup failed, initiating orderly shutdown", "err", err)
		runErr = err
	}

	logger.InfoContext(context.Background(), "Shutting down server...")

	shutdownCtx, shutdownCancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer shutdownCancel()

	shutdownManagedServers(shutdownCtx, logger, srv, metricsSrv, h3Server)
	serverWG.Wait()

	logger.InfoContext(context.Background(), "Server exiting")
	return runErr
}

func prepareTLSConfig(cfg *config.Config, logger *slog.Logger) (*tls.Config, error) {
	if cfg.TLSCertFile != "" && cfg.TLSKeyFile != "" {
		cert, err := tls.LoadX509KeyPair(cfg.TLSCertFile, cfg.TLSKeyFile)
		if err != nil {
			return nil, err
		}
		return &tls.Config{
			Certificates: []tls.Certificate{cert},
			MinVersion:   tls.VersionTLS13,
		}, nil
	}
	logger.InfoContext(context.Background(), "No TLS cert files provided; generating in-memory self-signed TLS 1.3 certificate for HTTP/3 listener")
	return tlsutil.GenerateSelfSignedTLSCert()
}

func initTracer(ctx context.Context, cfg *config.Config) (*sdktrace.TracerProvider, error) {
	// reuse cfg.GrpcUseTLS (already used for
	// file-processor gRPC) so the same env variable (GRPC_USE_TLS=false) switches
	// both connections to insecure mode for local dev.  Production default is TLS
	// because config.go:52 makes GrpcUseTLS=true when GRPC_USE_TLS is absent.
	opts := []otlptracegrpc.Option{
		otlptracegrpc.WithEndpoint(cfg.OtelEndpoint),
	}
	if cfg.GrpcUseTLS {
		opts = append(opts, otlptracegrpc.WithTLSCredentials(
			credentials.NewTLS(&tls.Config{MinVersion: tls.VersionTLS12}),
		))
	} else {
		opts = append(opts, otlptracegrpc.WithInsecure())
	}
	exporter, err := callNewOTLPTraceExporter(ctx, opts...)
	if err != nil {
		return nil, err
	}

	res, err := callNewOTelResource(ctx,
		resource.WithAttributes(
			semconv.ServiceNameKey.String("gateway"),
			attribute.String("environment", cfg.Environment),
		),
	)
	if err != nil {
		return nil, errors.Join(err, exporter.Shutdown(ctx))
	}

	tp := sdktrace.NewTracerProvider(
		sdktrace.WithBatcher(exporter),
		sdktrace.WithResource(res),
		// A span that ends during a panic would record its words, which can quote
		// the request. middleware.Recovery logs the panic without them.
		sdktrace.WithoutPanicRecording(),
	)
	otel.SetTracerProvider(tp)
	// Register composite propagator so W3C Baggage headers (user_id,
	// request_id) propagate alongside TraceContext across service boundaries.
	otel.SetTextMapPropagator(
		propagation.NewCompositeTextMapPropagator(
			propagation.TraceContext{},
			propagation.Baggage{},
		),
	)
	return tp, nil
}
