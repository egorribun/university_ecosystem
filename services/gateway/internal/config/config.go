package config

import (
	"context"
	"fmt"
	"log/slog"
	"net/url"
	"os"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/spiffe/go-spiffe/v2/spiffeid"
	"github.com/university-ecosystem/gateway/middleware"
)

// getEnvFloat64 reads a float64 from the given environment variable, returning
// defaultValue if the variable is empty or unparseable.
func getEnvFloat64(key string, defaultValue float64) float64 {
	valStr := os.Getenv(key)
	if valStr == "" {
		return defaultValue
	}
	val, err := strconv.ParseFloat(valStr, 64)
	if err != nil {
		slog.WarnContext(context.Background(), "invalid float env var, using default",
			"key", key, "value", valStr, "default", defaultValue)
		return defaultValue
	}
	return val
}

const defaultJWTIssuer = "university-ecosystem"

// Config holds the gateway configuration.
type Config struct {
	Port       string
	BackendURL string
	RedisURL   string
	// TrustedProxies lists the exact proxy IPs or CIDRs allowed to supply
	// forwarded client-address headers. Empty disables forwarded-header trust.
	TrustedProxies []string
	// RevocationRedisURL is the canonical cross-service session-revocation
	// store. It is deliberately separate from RedisURL, which owns rate-limit
	// state and may use another logical database.
	RevocationRedisURL string
	JWTSecret          string
	// JWTAudience binds access tokens to this relying party. It must match the
	// Python issuer's JWT_AUDIENCE setting.
	JWTAudience string
	// JWTIssuer binds verified tokens to the backend configured JWT_ISSUER.
	JWTIssuer string
	// jwtIssuerExplicit distinguishes an omitted dev value from an explicitly blank issuer.
	jwtIssuerExplicit bool
	// JWKSPublicKeyPEM is the PEM-encoded RSA/EC public key used to verify RS256 tokens.
	// Optional. When empty, only HS256 tokens are accepted. Set JWKS_PUBLIC_KEY_PEM to
	// enable RS256 support without a round-trip to the Python JWKS endpoint at startup.
	JWKSPublicKeyPEM  string
	FileProcessorAddr string
	// FileProcessingDisabled is set by FILE_PROCESSING_ENABLED=false for a
	// deployment that runs no file processor (it needs Temporal): nothing is
	// dialled, readiness does not wait for it and the sync route refuses.
	FileProcessingDisabled bool
	RateLimitRPS           int
	RateLimitBurst         int
	AllowedOrigins         []string
	SentryDSN              string
	Environment            string
	// Externalize hardcoded telemetry endpoints.
	OtelEndpoint string
	AppVersion   string
	// Toggle for gRPC TLS.
	GrpcUseTLS            bool
	GRPCCAFile            string
	GRPCClientCertFile    string
	GRPCClientKeyFile     string
	GRPCServerName        string
	GRPCClientIdentityURI string
	// InternalHMACSecret is the shared secret used to sign X-User-ID/X-Session-ID
	// headers set by this gateway. The backend verifies the resulting
	// X-Internal-Signature to reject requests that bypass the gateway.
	// Optional in dev; required in production for full zero-trust enforcement.
	InternalHMACSecret string
	// FileProcessingCapabilitySecret authenticates short-lived, backend-issued
	// proofs at the gateway/file-processor boundary. It is optional only for
	// local development; release environments fail closed when it is missing.
	FileProcessingCapabilitySecret string
	// JWKS hot-reload configuration.
	// When JWKSEndpoint is non-empty, the gateway periodically fetches the JWKS
	// from this URL and atomically swaps the RSA public key for RS256 verification.
	// JWKSPublicKeyPEM is still used as the initial/fallback key.
	JWKSEndpoint        string
	JWKSRefreshInterval int // seconds between JWKS fetches (default: 300 = 5 min)
	// SentryTracesSampleRate controls Sentry performance monitoring sample rate.
	// Default 1.0 (100%) for dev; recommend 0.1 (10%) for production.
	SentryTracesSampleRate float64
	// SPIFFE Workload API & mTLS configuration
	SpiffeEnabled         bool
	SpiffeEndpointSocket  string
	SpiffeTrustDomain     string
	SpiffeMyID            string
	FileProcessorSpiffeID string
	BackendSpiffeID       string
	WsHubSpiffeID         string
	// InternalHTTPMTLSEnabled (INTERNAL_HTTP_MTLS_ENABLED) turns on SPIFFE mTLS for
	// the token-bearing backend HTTP hops. It is deliberately separate
	// from SPIFFE_ENABLED, which also switches the file-processor gRPC transport.
	InternalHTTPMTLSEnabled bool
	// HTTP/3 QUIC & WebTransport Ingress Configuration
	H3Enabled      bool   // GATEWAY_H3_ENABLED (default: true)
	H3Port         string // GATEWAY_H3_PORT (default: "8443")
	H3AltSvcMaxAge int    // GATEWAY_H3_ALT_SVC_MAX_AGE (default: 2592000)
	TLSCertFile    string // TLS_CERT_FILE (optional in dev, required for prod H3)
	TLSKeyFile     string // TLS_KEY_FILE (optional in dev, required for prod H3)
	WsHubURL       string // WSHUB_URL (default: "http://ws-hub:8081")
}

// Load loads the configuration from environment variables
// It ensures critical secrets are present, enforcing a "Fail Secure" policy.
func Load() (*Config, error) {
	cfg, err := loadFromEnvironmentChecked()
	if err != nil {
		return nil, err
	}
	if err := validateConfig(cfg); err != nil {
		return nil, err
	}
	return cfg, nil
}

func loadFromEnvironmentChecked() (*Config, error) {
	revocationRedisURL := "redis://redis:6379/0"
	if value, explicitlySet, err := readSecretEnv("REVOCATION_REDIS_URL"); err != nil {
		return nil, err
	} else if explicitlySet {
		revocationRedisURL = strings.TrimSpace(value)
	}
	jwtSecret, _, err := readSecretEnv("JWT_SECRET")
	if err != nil {
		return nil, err
	}
	redisURL, redisURLSet, err := readSecretEnv("REDIS_URL")
	if err != nil {
		return nil, err
	}
	if !redisURLSet || redisURL == "" {
		redisURL = "redis://redis:6379/3"
	}
	internalHMACSecret, _, err := readSecretEnv("INTERNAL_HMAC_SECRET")
	if err != nil {
		return nil, err
	}
	fileProcessingSecret, _, err := readSecretEnv("FILE_PROCESSING_CAPABILITY_SECRET")
	if err != nil {
		return nil, err
	}
	jwtAudience := "university-ecosystem-api"
	if value, explicitlySet := os.LookupEnv("JWT_AUDIENCE"); explicitlySet {
		jwtAudience = strings.TrimSpace(value)
	}
	environment := getEnv("VITE_ENVIRONMENT", "development")
	jwtIssuer, issuerSet := os.LookupEnv("JWT_ISSUER")
	if issuerSet {
		jwtIssuer = middleware.TrimJWTIssuerWhitespace(jwtIssuer)
	} else {
		switch strings.ToLower(strings.TrimSpace(environment)) {
		case "staging", "production":
			// Release environments must receive the same explicit issuer as the backend.
			jwtIssuer = ""
		default:
			jwtIssuer = defaultJWTIssuer
		}
	}
	internalHTTPMTLSEnabled, err := parseInternalHTTPMTLSEnabled(os.Getenv("INTERNAL_HTTP_MTLS_ENABLED"))
	if err != nil {
		return nil, err
	}
	fileProcessingEnabled, err := parseFileProcessingEnabled(os.Getenv("FILE_PROCESSING_ENABLED"))
	if err != nil {
		return nil, err
	}

	return &Config{
		Port:               getEnv("GATEWAY_PORT", "8080"),
		BackendURL:         getEnv("BACKEND_URL", "http://backend:8000"),
		RedisURL:           redisURL,
		TrustedProxies:     getEnvSlice("GATEWAY_TRUSTED_PROXIES", nil),
		RevocationRedisURL: revocationRedisURL,
		JWTSecret:          jwtSecret, // No default — fail secure
		JWTAudience:        jwtAudience,
		JWTIssuer:          jwtIssuer,
		jwtIssuerExplicit:  issuerSet,
		JWKSPublicKeyPEM:   os.Getenv("JWKS_PUBLIC_KEY_PEM"), // Optional RS256 public key
		FileProcessorAddr:  getEnv("FILE_PROCESSOR_ADDR", "file-processor:50051"),
		// Enabled unless a deployment says otherwise.
		FileProcessingDisabled: !fileProcessingEnabled,
		RateLimitRPS:           getEnvInt("RATE_LIMIT_RPS", 100),
		RateLimitBurst:         getEnvInt("RATE_LIMIT_BURST", 200),
		AllowedOrigins:         getEnvSlice("ALLOWED_ORIGINS", []string{"http://localhost:3000", "http://localhost:5173"}),
		SentryDSN:              getEnv("SENTRY_DSN", ""),
		Environment:            environment,
		OtelEndpoint:           getEnv("OTEL_EXPORTER_OTLP_ENDPOINT", "tempo:4317"),
		AppVersion:             getEnv("APP_VERSION", "unknown"),
		// Fail-closed — TLS on by default. Set GRPC_USE_TLS=false
		// ONLY for local dev (docker-compose.yml). Production/K8s inherit TLS=true.
		GrpcUseTLS:            os.Getenv("GRPC_USE_TLS") != "false",
		GRPCCAFile:            os.Getenv("GRPC_CA_FILE"),
		GRPCClientCertFile:    os.Getenv("GRPC_CLIENT_CERT_FILE"),
		GRPCClientKeyFile:     os.Getenv("GRPC_CLIENT_KEY_FILE"),
		GRPCServerName:        os.Getenv("GRPC_SERVER_NAME"),
		GRPCClientIdentityURI: os.Getenv("GRPC_CLIENT_IDENTITY_URI"),
		// optional in dev, required in production.
		InternalHMACSecret:             internalHMACSecret,
		FileProcessingCapabilitySecret: fileProcessingSecret,
		// JWKS hot-reload. Set JWKS_ENDPOINT to enable.
		JWKSEndpoint:        os.Getenv("JWKS_ENDPOINT"),
		JWKSRefreshInterval: getEnvInt("JWKS_REFRESH_INTERVAL", 300),
		// Configurable Sentry sample rate. Default 1.0 for dev;
		// recommend 0.1 for production (set SENTRY_TRACES_SAMPLE_RATE=0.1).
		SentryTracesSampleRate:  getEnvFloat64("SENTRY_TRACES_SAMPLE_RATE", 1.0),
		SpiffeEnabled:           os.Getenv("SPIFFE_ENABLED") == "true",
		SpiffeEndpointSocket:    getEnv("SPIFFE_ENDPOINT_SOCKET", "unix:///run/spire/sockets/agent.sock"),
		SpiffeTrustDomain:       getEnv("SPIFFE_TRUST_DOMAIN", "university.ecosystem"),
		SpiffeMyID:              getEnv("SPIFFE_MY_ID", "spiffe://university.ecosystem/ns/default/sa/gateway"),
		FileProcessorSpiffeID:   getEnv("FILE_PROCESSOR_SPIFFE_ID", "spiffe://university.ecosystem/ns/default/sa/file-processor"),
		BackendSpiffeID:         getEnv("BACKEND_SPIFFE_ID", "spiffe://university.ecosystem/ns/default/sa/app"),
		WsHubSpiffeID:           getEnv("WSHUB_SPIFFE_ID", "spiffe://university.ecosystem/ns/default/sa/ws-hub"),
		InternalHTTPMTLSEnabled: internalHTTPMTLSEnabled,
		H3Enabled:               getEnvBool("GATEWAY_H3_ENABLED", true),
		H3Port:                  getEnv("GATEWAY_H3_PORT", "8443"),
		H3AltSvcMaxAge:          getEnvInt("GATEWAY_H3_ALT_SVC_MAX_AGE", 2592000),
		TLSCertFile:             os.Getenv("TLS_CERT_FILE"),
		TLSKeyFile:              os.Getenv("TLS_KEY_FILE"),
		WsHubURL:                getEnv("WSHUB_URL", "http://ws-hub:8081"),
	}, nil
}

func validateConfig(cfg *Config) error {
	environment := strings.ToLower(strings.TrimSpace(cfg.Environment))
	isRelease := environment == "staging" || environment == "production"
	if !isRelease && !cfg.jwtIssuerExplicit && cfg.JWTIssuer == "" {
		// Directly constructed development configs keep the backend-matched default.
		cfg.JWTIssuer = defaultJWTIssuer
	}
	if err := validateRequestSettings(cfg); err != nil {
		return err
	}
	if err := validateBackendTransport(cfg); err != nil {
		return err
	}
	if isRelease {
		cfg.InternalHMACSecret = strings.TrimSpace(cfg.InternalHMACSecret)
		if err := validateInternalHMACSecret(cfg.InternalHMACSecret); err != nil {
			return err
		}
		cfg.FileProcessingCapabilitySecret = strings.TrimSpace(cfg.FileProcessingCapabilitySecret)
		if err := validateFileProcessingCapabilitySecret(cfg.FileProcessingCapabilitySecret); err != nil {
			return err
		}
		if !cfg.GrpcUseTLS {
			return fmt.Errorf("GRPC_USE_TLS=true is required in %s", environment)
		}
		// Without the file processor no gRPC connection is opened.
		if !cfg.SpiffeEnabled && !cfg.FileProcessingDisabled {
			if err := validateConventionalGRPCConfig(cfg, environment); err != nil {
				return err
			}
		}
	}

	// If JWKS hot-reload is enabled but refresh interval is invalid,
	// fall back to the default (300s) to prevent tight-loop polling.
	if cfg.JWKSEndpoint != "" && cfg.JWKSRefreshInterval <= 0 {
		cfg.JWKSRefreshInterval = 300
	}

	return nil
}

func validateRequestSettings(cfg *Config) error {
	if cfg.JWTSecret == "" {
		// CRITICAL: Fail to start if no secret is provided.
		return fmt.Errorf("JWT_SECRET environment variable is not set")
	}
	if cfg.RevocationRedisURL == "" {
		return fmt.Errorf("REVOCATION_REDIS_URL environment variable must not be blank")
	}
	if cfg.JWTAudience == "" {
		return fmt.Errorf("JWT_AUDIENCE environment variable must not be blank")
	}
	if err := validateJWTIssuer(cfg.JWTIssuer); err != nil {
		return err
	}
	if cfg.RateLimitRPS <= 0 {
		return fmt.Errorf("RATE_LIMIT_RPS must be greater than zero")
	}
	if cfg.RateLimitBurst <= 0 {
		return fmt.Errorf("RATE_LIMIT_BURST must be greater than zero")
	}
	return nil
}

func validateJWTIssuer(issuer string) error {
	normalized := middleware.TrimJWTIssuerWhitespace(issuer)
	if normalized == "" {
		return fmt.Errorf("JWT_ISSUER must not be empty")
	}
	if utf8.RuneCountInString(normalized) > 512 || strings.IndexFunc(normalized, func(r rune) bool { return r < 0x20 }) >= 0 {
		return fmt.Errorf("JWT_ISSUER contains invalid characters")
	}
	return nil
}

// validateInternalHMACSecret rejects predictable gateway/backend trust-boundary
// keys before the gateway starts signing identity headers. A minimum length is
// necessary but not sufficient: repeated values and copied placeholders remain
// guessable even when padded to 32 bytes. The check is deliberately structural
// and never logs or returns the configured secret.
func validateInternalHMACSecret(secret string) error {
	return validateStrongSecret("INTERNAL_HMAC_SECRET", secret)
}

func validateFileProcessingCapabilitySecret(secret string) error {
	return validateStrongSecret("FILE_PROCESSING_CAPABILITY_SECRET", secret)
}

func validateStrongSecret(name, secret string) error {
	normalized := strings.TrimSpace(secret)
	if len([]byte(normalized)) < 32 {
		return fmt.Errorf("%s must contain at least 32 bytes of entropy", name)
	}

	secretBytes := []byte(normalized)
	distinct := make(map[byte]struct{}, len(secretBytes))
	for _, value := range secretBytes {
		distinct[value] = struct{}{}
	}
	repeated := len(distinct) < 4 || isRepeatedSecret(secretBytes)
	lower := strings.ToLower(normalized)
	for _, placeholder := range []string{
		"change_me",
		"change-me",
		"changeme",
		"placeholder",
		"example",
		"your-secret",
		"internal_hmac_secret",
		"internal-hmac-secret",
		"file-processing-capability-secret",
		"test-secret",
		"dummy-secret",
	} {
		if strings.Contains(lower, placeholder) {
			return fmt.Errorf(
				"%s must contain at least 32 bytes of entropy; placeholder or repeated values are not allowed",
				name,
			)
		}
	}
	if repeated {
		return fmt.Errorf(
			"%s must contain at least 32 bytes of entropy; placeholder or repeated values are not allowed",
			name,
		)
	}
	return nil
}

// isRepeatedSecret reports whether the complete value consists of a repeated
// block no longer than eight bytes (for example, "abcd" repeated 16 times).
// Such values are deterministic and unsuitable as a trust-boundary key.
func isRepeatedSecret(value []byte) bool {
	for blockLen := 1; blockLen <= 8; blockLen++ {
		if len(value)%blockLen != 0 || len(value)/blockLen < 2 {
			continue
		}
		block := value[:blockLen]
		repeated := true
		for offset := blockLen; offset < len(value); offset += blockLen {
			for index := range block {
				if value[offset+index] != block[index] {
					repeated = false
					break
				}
			}
			if !repeated {
				break
			}
		}
		if repeated {
			return true
		}
	}
	return false
}

func validateConventionalGRPCConfig(cfg *Config, environment string) error {
	required := []struct {
		name  string
		value string
	}{
		{name: "GRPC_CA_FILE", value: cfg.GRPCCAFile},
		{name: "GRPC_CLIENT_CERT_FILE", value: cfg.GRPCClientCertFile},
		{name: "GRPC_CLIENT_KEY_FILE", value: cfg.GRPCClientKeyFile},
		{name: "GRPC_SERVER_NAME", value: cfg.GRPCServerName},
		{name: "GRPC_CLIENT_IDENTITY_URI", value: cfg.GRPCClientIdentityURI},
	}
	for _, item := range required {
		if strings.TrimSpace(item.value) == "" {
			return fmt.Errorf("%s is required for conventional gRPC mTLS in %s", item.name, environment)
		}
	}
	return ValidateGRPCClientIdentityURI(cfg.GRPCClientIdentityURI)
}

// ValidateGRPCClientIdentityURI accepts one canonical SPIFFE URI only. The
// certificate validator compares the parsed URI SAN byte-for-byte to this
// value, so aliases must fail at configuration load rather than at runtime.
func ValidateGRPCClientIdentityURI(value string) error {
	identity, err := spiffeid.FromString(value)
	if err != nil || identity.String() != value {
		return fmt.Errorf("GRPC_CLIENT_IDENTITY_URI must be one canonical SPIFFE URI")
	}
	return nil
}

// parseFileProcessingEnabled rejects anything but the standard boolean
// spellings, so a typo cannot leave the gateway waiting for a file processor
// that was switched off.
func parseFileProcessingEnabled(raw string) (bool, error) {
	value := strings.TrimSpace(raw)
	if value == "" {
		return true, nil
	}
	enabled, err := strconv.ParseBool(value)
	if err != nil {
		return false, fmt.Errorf("FILE_PROCESSING_ENABLED must be a boolean, got %q", value)
	}
	return enabled, nil
}

// parseInternalHTTPMTLSEnabled accepts the standard boolean spellings and rejects
// anything else, so a typo can never silently leave backend traffic in plaintext.
func parseInternalHTTPMTLSEnabled(raw string) (bool, error) {
	value := strings.TrimSpace(raw)
	if value == "" {
		return false, nil
	}
	enabled, err := strconv.ParseBool(value)
	if err != nil {
		return false, fmt.Errorf("INTERNAL_HTTP_MTLS_ENABLED must be a boolean, got %q", value)
	}
	return enabled, nil
}

// BackendMTLSEnabled reports whether token-bearing backend HTTP hops must use
// SPIFFE mTLS. The gateway proxy and the JWKS fetch depend on it.
func (c *Config) BackendMTLSEnabled() bool {
	return c.SpiffeEnabled || c.InternalHTTPMTLSEnabled
}

// validateBackendTransport fails closed when backend mTLS is requested but the
// backend URL would carry token-bearing requests in plaintext. Both
// SPIFFE_ENABLED and INTERNAL_HTTP_MTLS_ENABLED install the backend TLS config,
// which a plaintext transport silently ignores, so both require https.
func validateBackendTransport(cfg *Config) error {
	if !cfg.BackendMTLSEnabled() {
		return nil
	}
	backend, err := url.Parse(cfg.BackendURL)
	if err != nil || backend.Scheme != "https" || backend.Host == "" {
		return fmt.Errorf("BACKEND_URL must be an https URL when backend mTLS is enabled (SPIFFE_ENABLED or INTERNAL_HTTP_MTLS_ENABLED=true)")
	}
	if _, err := spiffeid.FromString(cfg.BackendSpiffeID); err != nil {
		return fmt.Errorf("BACKEND_SPIFFE_ID must be a canonical SPIFFE ID when backend mTLS is enabled: %w", err)
	}
	return nil
}

func getEnv(key, defaultValue string) string {
	if value := os.Getenv(key); value != "" {
		return value
	}
	return defaultValue
}

func getEnvInt(key string, defaultValue int) int {
	valStr := os.Getenv(key)
	if valStr == "" {
		return defaultValue
	}
	val, err := strconv.Atoi(valStr)
	if err != nil {
		slog.WarnContext(context.Background(), "invalid integer env var, using default",
			"key", key, "value", valStr, "default", defaultValue)
		return defaultValue
	}
	return val
}

func getEnvSlice(key string, defaultValue []string) []string {
	valStr := os.Getenv(key)
	if valStr == "" {
		return defaultValue
	}
	// Split by comma
	parts := strings.Split(valStr, ",")
	var result []string
	for _, p := range parts {
		if trimmed := strings.TrimSpace(p); trimmed != "" {
			result = append(result, trimmed)
		}
	}
	if len(result) == 0 {
		return defaultValue
	}
	return result
}

func getEnvBool(key string, defaultValue bool) bool {
	valStr := os.Getenv(key)
	if valStr == "" {
		return defaultValue
	}
	val, err := strconv.ParseBool(valStr)
	if err != nil {
		slog.WarnContext(context.Background(), "invalid boolean env var, using default",
			"key", key, "value", valStr, "default", defaultValue)
		return defaultValue
	}
	return val
}
