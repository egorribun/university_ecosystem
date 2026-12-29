package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/nats-io/nats.go"
	"github.com/prometheus/client_golang/prometheus/promhttp"
	"github.com/redis/go-redis/v9"
	"go.opentelemetry.io/contrib/instrumentation/net/http/otelhttp"

	"github.com/university-ecosystem/services/pkg/logging"
	"github.com/university-ecosystem/services/pkg/spiffe"
	"github.com/university-ecosystem/ws-hub/internal/telemetry"
	"github.com/university-ecosystem/ws-hub/pkg/config"
	"github.com/university-ecosystem/ws-hub/pkg/hub"
)

// Bootstrap seams keep failure handling deterministic in unit tests while
// production continues to use the concrete implementations below.
var (
	initTracerFunc           = telemetry.InitTracer
	initRedisFunc            = initRedis
	initRevocationRedisFunc  = initRevocationRedis
	initSpiffeClientFunc     = initSpiffeClient
	setupHubFunc             = setupHubWithRevocation
	newBackendAuthClientFunc = hub.NewInternalAPIAuthClientWithToken
	newRuntimeHubFunc        = hub.NewHub
	runServerFunc            = runServer
	newSpiffeClientFunc      = spiffe.NewClient
	closeRedisFunc           = func(client *redis.Client) error { return client.Close() }
	closeSpiffeClientFunc    = func(client *spiffe.Client) error { return client.Close() }
	setupJWKSFunc            = func(h *hub.Hub, ctx context.Context, url string) error { return h.SetupJWKS(ctx, url) }
	subscribeNATSFunc        = func(h *hub.Hub, ctx context.Context) error { return h.SubscribeToNATS(ctx) }
	configureAuthSPIFFEFunc  = func(client *hub.InternalAPIAuthClient, spiffeClient *spiffe.Client, serverID string) error {
		return client.WithSPIFFE(spiffeClient, serverID)
	}
	healthNATSConnectedFunc   = func(conn *nats.Conn) bool { return conn != nil && conn.IsConnected() }
	healthRedisConfiguredFunc = func(client *redis.Client) bool { return client != nil }
	healthRedisPingFunc       = func(ctx context.Context, client *redis.Client) error {
		if client == nil {
			return nil
		}
		return client.Ping(ctx).Err()
	}
	healthJWKSReadyFunc = func(h *hub.Hub) bool { return h.HasJWKSCache() }
	// a replica whose cache.revoke replay is still draining is not ready.
	healthRevocationCatchingUpFunc = func(h *hub.Hub) bool { return h.AdmissionClosed() }
	shutdownHTTPServerFunc         = func(server *http.Server, ctx context.Context) error { return server.Shutdown(ctx) }
)

func main() {
	if err := run(); err != nil {
		os.Exit(1)
	}
}

func run() error {
	logger := initLogger()
	// Install the redacting logger as the process default before any helper
	// that may fall back to slog.Default is invoked. This keeps startup and
	// third-party diagnostics on the same PII/credential-safe boundary.
	slog.SetDefault(logger)

	cfg, err := config.LoadConfig()
	if err != nil {
		logger.ErrorContext(context.Background(), "Failed to load configuration", "err", err)
		return err
	}
	if cfg.InternalSecret == "" {
		logger.ErrorContext(context.Background(), "WS_HUB_INTERNAL_SECRET is not set — generate with: openssl rand -hex 32")
		return errors.New("WS_HUB_INTERNAL_SECRET is not set")
	}
	if err := validateInternalAuthToken(cfg); err != nil {
		logger.ErrorContext(context.Background(), "Internal callback authentication is not configured", "err", err)
		return err
	}
	if err := validateListenPorts(cfg); err != nil {
		logger.ErrorContext(context.Background(), "Listen port configuration is invalid", "err", err)
		return err
	}

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	defer initializeTracerShutdown(ctx, cfg, logger)()

	nc, err := getInitNats()(ctx, cfg, logger)
	if err != nil {
		logger.ErrorContext(ctx, "NATS initialization returned error", "err", err)
		return err
	}
	defer closeNATSConnection(nc)

	rdb := initRedisFunc(ctx, cfg, logger)
	defer closeRedisConnection(ctx, rdb, logger)
	revocationRDB, err := initRevocationRedisFunc(ctx, cfg, logger)
	if err != nil {
		return err
	}
	defer closeRedisConnection(ctx, revocationRDB, logger)

	spiffeClient, err := initSpiffeClientFunc(ctx, cfg, logger)
	if err != nil {
		return err
	}
	defer closeSPIFFEClient(ctx, spiffeClient, logger)

	h, err := setupHubFunc(ctx, cfg, logger, nc, rdb, revocationRDB, spiffeClient)
	if err != nil {
		logger.ErrorContext(ctx, "Hub setup failed", "err", err)
		return err
	}
	// Cancel ctx BEFORE closing SPIFFE, Redis, and NATS (LIFO defer order) so
	// background goroutines stop before transport clients close.
	defer cancel()
	mux := http.NewServeMux()
	setupHandlers(mux, h, cfg, logger, nc, rdb, revocationRDB)
	return runServerFunc(cfg, logger, h, mux)
}

func validateInternalAuthToken(cfg *config.Config) error {
	environment := strings.ToLower(strings.TrimSpace(cfg.Environment))
	if environment != "staging" && environment != "production" {
		return nil
	}
	if strings.TrimSpace(cfg.InternalAuthToken) == "" {
		return errors.New("INTERNAL_AUTH_TOKEN is not set for staging/production")
	}
	return nil
}

func validateListenPorts(cfg *config.Config) error {
	port, err := strconv.Atoi(cfg.Port)
	if err != nil || port < 0 || port > 65535 {
		return errors.New("WebSocket invalid port: listen port must be between 0 and 65535")
	}
	return nil
}

func initializeTracerShutdown(ctx context.Context, cfg *config.Config, logger *slog.Logger) func() {
	tp, err := initTracerFunc(ctx, cfg)
	if err != nil {
		logger.ErrorContext(ctx, "OpenTelemetry initialization failed", "err", err)
		return func() {}
	}
	return func() {
		shutdownCtx, shutdownCancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
		defer shutdownCancel()
		if err := tp.Shutdown(shutdownCtx); err != nil {
			logger.ErrorContext(shutdownCtx, "Failed to shutdown tracer provider", "err", err)
		}
	}
}

func closeNATSConnection(nc *nats.Conn) {
	if nc == nil {
		return
	}
	nc.Close()
}

func closeRedisConnection(ctx context.Context, rdb *redis.Client, logger *slog.Logger) {
	if rdb == nil {
		return
	}
	if err := closeRedisFunc(rdb); err != nil {
		logger.ErrorContext(ctx, "Failed to close Redis connection", "err", err)
	}
}

func closeSPIFFEClient(ctx context.Context, spiffeClient *spiffe.Client, logger *slog.Logger) {
	if spiffeClient == nil {
		return
	}
	if err := closeSpiffeClientFunc(spiffeClient); err != nil {
		logger.WarnContext(ctx, "Failed to close SPIFFE client", "err", err)
	}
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

var (
	initNatsMu sync.RWMutex
	initNats   = defaultInitNats
)

func getInitNats() func(context.Context, *config.Config, *slog.Logger) (*nats.Conn, error) {
	initNatsMu.RLock()
	defer initNatsMu.RUnlock()
	return initNats
}

func defaultInitNats(ctx context.Context, cfg *config.Config, logger *slog.Logger) (*nats.Conn, error) {
	if err := validateNATSAuthentication(cfg); err != nil {
		return nil, err
	}

	natsOpts := []nats.Option{
		nats.RetryOnFailedConnect(true),
		nats.MaxReconnects(-1),
		nats.ReconnectWait(2 * time.Second),
	}
	if cfg.NatsAuthToken != "" {
		natsOpts = append(natsOpts, nats.Token(cfg.NatsAuthToken))
	} else if cfg.NatsUser != "" || cfg.NatsPassword != "" {
		natsOpts = append(natsOpts, nats.UserInfo(cfg.NatsUser, cfg.NatsPassword))
	}
	nc, err := nats.Connect(cfg.NatsURL, natsOpts...)
	if err != nil {
		logger.ErrorContext(ctx, "Failed to connect to NATS", "err", err)
		return nil, err
	}
	return nc, nil
}

func validateNATSAuthentication(cfg *config.Config) error {
	if cfg.NatsAuthToken != "" && (cfg.NatsUser != "" || cfg.NatsPassword != "") {
		return errors.New("NATS_AUTH_TOKEN is mutually exclusive with NATS_USER and NATS_PASSWORD")
	}
	if cfg.NatsAuthToken == "" && cfg.NatsUser == "" && cfg.NatsPassword == "" {
		return nil
	}

	for _, serverURL := range strings.Split(cfg.NatsURL, ",") {
		parsed, err := url.Parse(strings.TrimSpace(serverURL))
		if err != nil || parsed.Scheme == "" || parsed.Host == "" {
			return errors.New("NATS_URL is invalid for explicit authentication")
		}
		if parsed.User != nil {
			return errors.New("NATS_URL must not contain credentials when explicit NATS authentication is configured")
		}
	}
	return nil
}

func redisOptions(cfg *config.Config) (*redis.Options, error) {
	if strings.HasPrefix(cfg.RedisURL, "redis://") || strings.HasPrefix(cfg.RedisURL, "rediss://") {
		options, err := redis.ParseURL(cfg.RedisURL)
		if err != nil {
			return nil, errors.New("REDIS_URL is invalid")
		}
		if options.TLSConfig != nil && options.TLSConfig.InsecureSkipVerify {
			return nil, errors.New("REDIS_URL must not disable TLS certificate verification")
		}
		options.ContextTimeoutEnabled = true
		return options, nil
	}

	return &redis.Options{
		Addr:                  cfg.RedisURL,
		Password:              cfg.RedisPassword,
		DB:                    cfg.RedisDB,
		ContextTimeoutEnabled: true,
	}, nil
}

func initRedis(ctx context.Context, cfg *config.Config, logger *slog.Logger) *redis.Client {
	options, err := redisOptions(cfg)
	if err != nil {
		logger.WarnContext(ctx, "Redis configuration is invalid, continuing without L2 cache", "err", err)
		return nil
	}
	rdb := newRedisClientFunc(options)
	if err := connectRedis(ctx, logger, "redis", rdb, appRedisConnectPolicy); err != nil {
		// Neither a Redis that is merely late nor one that rejects the credentials
		// for now (a rotation in progress) is a reason to drop the client for the
		// life of the process: the pool dials, and authenticates, again on the next
		// command, readiness pings it, and the L2 cache and the admission reset
		// recover once it answers. A rejection only skips the retry window.
		if errors.Is(err, errRedisRejected) {
			logger.ErrorContext(ctx, "Redis rejected the configured credentials; keeping the client, readiness stays unhealthy until they are accepted", "err", err)
		} else {
			logger.WarnContext(ctx, "Redis is not reachable yet; keeping the client, readiness stays unhealthy until it answers", "err", err)
		}
		return rdb
	}
	logger.InfoContext(ctx, "Redis connected (L2 Cache enabled)", "addr", options.Addr)
	return rdb
}

func revocationRedisOptions(rawURL string) (*redis.Options, error) {
	options, err := redis.ParseURL(rawURL)
	if err != nil {
		// net/url parse errors can echo the complete input, including userinfo.
		return nil, errors.New("REVOCATION_REDIS_URL is invalid")
	}
	if options.TLSConfig != nil && options.TLSConfig.InsecureSkipVerify {
		return nil, errors.New("REVOCATION_REDIS_URL must not disable TLS certificate verification")
	}
	return options, nil
}

// initRevocationRedis logs every failure once, so the process never exits
// without a line saying why. The error carries no credentials.
func initRevocationRedis(ctx context.Context, cfg *config.Config, logger *slog.Logger) (*redis.Client, error) {
	client, err := connectRevocationRedis(ctx, cfg, logger)
	if err != nil {
		logger.ErrorContext(ctx, "Revocation Redis initialization failed", "err", err)
		return nil, err
	}
	return client, nil
}

func connectRevocationRedis(ctx context.Context, cfg *config.Config, logger *slog.Logger) (*redis.Client, error) {
	if cfg.RevocationRedisURL == "" {
		return nil, errors.New("REVOCATION_REDIS_URL is not set")
	}
	options, err := revocationRedisOptions(cfg.RevocationRedisURL)
	if err != nil {
		return nil, err
	}
	client := newRedisClientFunc(options)
	if err := connectRedis(ctx, logger, "revocation_redis", client, revocationRedisConnectPolicy); err != nil {
		if closeErr := closeRedisFunc(client); closeErr != nil {
			return nil, fmt.Errorf("connect revocation Redis: %w; close client: %v", err, closeErr)
		}
		return nil, fmt.Errorf("connect revocation Redis: %w", err)
	}
	logger.InfoContext(ctx, "Revocation Redis connected", "url", options.Addr)
	return client, nil
}

func setupHubWithRevocation(ctx context.Context, cfg *config.Config, logger *slog.Logger, nc *nats.Conn, rdb, revocationRDB *redis.Client, spiffeClients ...*spiffe.Client) (*hub.Hub, error) {
	var spiffeClient *spiffe.Client
	if len(spiffeClients) > 0 {
		spiffeClient = spiffeClients[0]
	}
	authClient, err := newBackendAuthClientFunc(cfg.BackendURL, cfg.InternalAuthToken, rdb)
	if err != nil {
		logger.ErrorContext(ctx, "Failed to construct backend auth client", "err", err)
		return nil, fmt.Errorf("construct backend auth client: %w", err)
	}
	if cfg.SpiffeEnabled {
		if spiffeClient == nil {
			logger.ErrorContext(ctx, "SPIFFE is enabled but spiffeClient is nil")
			return nil, http.ErrServerClosed
		}
		if err := configureAuthSPIFFEFunc(authClient, spiffeClient, cfg.BackendSpiffeID); err != nil {
			logger.ErrorContext(ctx, "Failed to configure SPIFFE mTLS for backend auth client", "err", err)
			return nil, fmt.Errorf("configure backend auth SPIFFE mTLS: %w", err)
		}
	}
	authClient.StartEviction(ctx)
	// revocationRDB holds the one-time upgrade tickets and the revoked sessions;
	// rdb is the cache Redis.
	//nolint:contextcheck
	h, err := newRuntimeHubFunc(nc, logger, authClient, cfg, rdb, revocationRDB)
	if err != nil {
		logger.ErrorContext(ctx, "Failed to construct ws-hub", "err", err)
		return nil, fmt.Errorf("construct ws-hub: %w", err)
	}
	// A real service bootstrap always has a dedicated revocation Redis: run()
	// fails before reaching this point when it cannot initialise one. Keep the
	// nil guard for isolated health/unit fixtures, whose action path is never
	// exposed and whose Hub checker is fail-closed by default.
	if revocationRDB != nil {
		if err := h.StartSessionRevocationListener(ctx); err != nil {
			h.Stop() //nolint:contextcheck // Hub.Stop cancels its own lifecycle context.
			return nil, fmt.Errorf("start session revocation listener: %w", err)
		}
	}

	if cfg.JWKSURL != "" {
		if err := setupJWKSFunc(h, ctx, cfg.JWKSURL); err != nil {
			logger.ErrorContext(ctx, "Failed to setup JWKS", "err", err)
			h.Stop() //nolint:contextcheck // Hub.Stop cancels its own lifecycle context.
			return nil, err
		}
	}

	h.StartLimiterCleanup(ctx)
	hub.StartTrackedGoroutine(func() { h.Run(ctx) })
	if nc != nil {
		if err := subscribeNATSFunc(h, ctx); err != nil {
			h.Stop() //nolint:contextcheck // Hub.Stop cancels its own lifecycle context.
			return nil, err
		}
	}
	hub.SetAllowedOrigins(cfg.AllowedOrigins)
	return h, nil
}

const redisHealthPingTimeout = 2 * time.Second

// readinessRedisCacheTTL bounds how stale a readiness Redis ping may be, so a
// probe storm does not become a ping storm. A recovered Redis is reported ready
// at most this long after it answers.
var readinessRedisCacheTTL = 5 * time.Second

type redisPingCache struct {
	mu      sync.Mutex
	err     error
	updated time.Time
	logger  *slog.Logger
	name    string
}

func (c *redisPingCache) ping(ctx context.Context, rdb *redis.Client, ttl time.Duration) string {
	if !healthRedisConfiguredFunc(rdb) {
		return "not configured"
	}
	c.mu.Lock()
	if !c.updated.IsZero() && time.Since(c.updated) <= ttl {
		err := c.err
		c.mu.Unlock()
		if err != nil {
			return "unhealthy"
		}
		return ""
	}
	c.mu.Unlock()

	pingCtx, cancel := context.WithTimeout(ctx, redisHealthPingTimeout)
	err := healthRedisPingFunc(pingCtx, rdb)
	cancel()
	if err != nil && ctx.Err() != nil {
		return "unhealthy"
	}

	c.mu.Lock()
	recovered := c.err != nil && err == nil
	c.err = err
	c.updated = time.Now()
	c.mu.Unlock()

	if err != nil {
		if c.logger != nil {
			c.logger.WarnContext(ctx, "Readiness Redis ping failed", "dependency", c.name, "err", err)
		}
		return "unhealthy"
	}
	if recovered && c.logger != nil {
		c.logger.InfoContext(ctx, "Readiness Redis ping recovered", "dependency", c.name)
	}
	return ""
}

func newReadinessHandler(h *hub.Hub, logger *slog.Logger, nc *nats.Conn, rdb *redis.Client, revocationRDB *redis.Client) http.HandlerFunc {
	appCache := redisPingCache{logger: logger, name: "redis"}
	revCache := redisPingCache{logger: logger, name: "revocation_redis"}

	return func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		checks := map[string]string{}
		if !healthNATSConnectedFunc(nc) {
			checks["nats"] = "disconnected"
		}
		if status := appCache.ping(r.Context(), rdb, readinessRedisCacheTTL); status != "" {
			checks["redis"] = status
		}
		if status := revCache.ping(r.Context(), revocationRDB, readinessRedisCacheTTL); status != "" {
			checks["revocation_redis"] = status
		}
		if !healthJWKSReadyFunc(h) {
			checks["jwks"] = "not initialized"
		}
		// a replica whose revocation replay is still draining is not ready.
		if healthRevocationCatchingUpFunc(h) {
			checks["revocation_replay"] = "catching up"
		}
		if len(checks) > 0 {
			w.WriteHeader(http.StatusServiceUnavailable)
			if err := json.NewEncoder(w).Encode(map[string]interface{}{
				"status": "degraded", "checks": checks,
			}); err != nil {
				logger.ErrorContext(r.Context(), "Failed to encode readiness response", "err", err)
			}
			return
		}
		if err := json.NewEncoder(w).Encode(map[string]string{"status": "ready"}); err != nil {
			logger.ErrorContext(r.Context(), "Failed to encode readiness response", "err", err)
		}
	}
}

func setupHandlers(mux *http.ServeMux, h *hub.Hub, cfg *config.Config, logger *slog.Logger, nc *nats.Conn, rdb *redis.Client, revocationClients ...*redis.Client) {
	revocationRDB := rdb
	if len(revocationClients) > 0 {
		revocationRDB = revocationClients[0]
	}
	websocketHandler := otelhttp.NewHandler(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h.HandleWebSocket(w, r, cfg)
	}), "websocket_upgrade")
	mux.Handle("/ws", websocketHandler)
	mux.Handle("/ws/chat", websocketHandler)

	// Separated liveness from readiness.
	// /health/live — always returns 200 if the process is running (K8s liveness).
	// /health/ready — checks NATS, Redis, and JWKS (K8s readiness).
	// /health — backward-compatible alias for /health/live.
	mux.Handle("/health/live", otelhttp.NewHandler(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if err := json.NewEncoder(w).Encode(map[string]string{"status": "alive"}); err != nil {
			logger.ErrorContext(r.Context(), "Failed to encode liveness response", "err", err)
		}
	}), "health_live"))

	mux.Handle("/health/ready", otelhttp.NewHandler(newReadinessHandler(h, logger, nc, rdb, revocationRDB), "health_ready"))

	// Backward-compatible /health (alias for /health/live).
	mux.Handle("/health", otelhttp.NewHandler(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if err := json.NewEncoder(w).Encode(map[string]string{"status": "healthy"}); err != nil {
			logger.ErrorContext(r.Context(), "Failed to encode health check response", "err", err)
		}
	}), "health_check"))
}

// newMetricsServer builds the scrape-only Prometheus listener. It is kept out
// of the public WebSocket mux, so unauthenticated metrics are reachable only
// through the metrics bind address and its network policy.
func newMetricsServer(addr string) *http.Server {
	mux := http.NewServeMux()
	mux.Handle("/metrics", promhttp.Handler())
	return &http.Server{
		Addr:              addr,
		Handler:           mux,
		ReadTimeout:       10 * time.Second,
		WriteTimeout:      10 * time.Second,
		IdleTimeout:       120 * time.Second,
		ReadHeaderTimeout: 5 * time.Second,
		MaxHeaderBytes:    1 << 13,
	}
}

func setupSignalChannel(signalChannels ...chan os.Signal) (<-chan os.Signal, func()) {
	if len(signalChannels) > 0 && signalChannels[0] != nil {
		return signalChannels[0], func() {}
	}

	quit := make(chan os.Signal, 1)
	signal.Notify(quit, syscall.SIGINT, syscall.SIGTERM)
	return quit, func() { signal.Stop(quit) }
}

func waitForShutdown(quit <-chan os.Signal, errChan <-chan error, logger *slog.Logger) error {
	select {
	case err := <-errChan:
		logger.ErrorContext(context.Background(), "Server error", "err", err)
		return err
	case <-quit:
		return nil
	}
}

func runServer(cfg *config.Config, logger *slog.Logger, h *hub.Hub, mux *http.ServeMux, signalChannels ...chan os.Signal) error {
	server := &http.Server{
		Addr:              ":" + cfg.Port,
		Handler:           mux,
		ReadTimeout:       10 * time.Second,
		WriteTimeout:      10 * time.Second,
		IdleTimeout:       120 * time.Second,
		ReadHeaderTimeout: 5 * time.Second,
		MaxHeaderBytes:    1 << 13,
	}

	quit, stopSignals := setupSignalChannel(signalChannels...)
	defer stopSignals()

	// Use channel-based error propagation instead of os.Exit in
	// goroutine — ensures deferred cleanup (NATS close, Redis close, tracer
	// shutdown) always executes. Matches gateway pattern.
	errChan := make(chan error, 2)
	hub.StartTrackedGoroutine(func() {
		logger.InfoContext(context.Background(), "Starting WebSocket Hub (TCP)", "port", cfg.Port)
		if err := server.ListenAndServe(); err != nil && err != http.ErrServerClosed {
			errChan <- err
		}
	})

	// A metrics listener failure is a startup/runtime error like the others:
	// the process must not run without the configured scrape boundary.
	var metricsServer *http.Server
	if cfg.MetricsAddr != "" {
		metricsServer = newMetricsServer(cfg.MetricsAddr)
		hub.StartTrackedGoroutine(func() {
			logger.InfoContext(context.Background(), "Starting metrics listener", "addr", cfg.MetricsAddr)
			if err := metricsServer.ListenAndServe(); err != nil && err != http.ErrServerClosed {
				errChan <- err
			}
		})
	}

	runErr := waitForShutdown(quit, errChan, logger)

	logger.InfoContext(context.Background(), "Shutting down...")
	var stopWG sync.WaitGroup
	stopWG.Add(1)
	hub.StartTrackedGoroutine(func() {
		defer stopWG.Done()
		h.Stop()
	})

	httpShutdownCtx, httpShutdownCancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer httpShutdownCancel()
	if err := shutdownHTTPServerFunc(server, httpShutdownCtx); err != nil {
		logger.ErrorContext(context.Background(), "Server forced to shutdown", "err", err)
	}
	if metricsServer != nil {
		metricsShutdownCtx, metricsShutdownCancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer metricsShutdownCancel()
		if err := shutdownHTTPServerFunc(metricsServer, metricsShutdownCtx); err != nil {
			logger.ErrorContext(context.Background(), "Metrics listener forced to shutdown", "err", err)
		}
	}
	stopWG.Wait()
	return runErr
}
