package config

import (
	"crypto/rand"
	"encoding/base64"
	"os"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func randomStrongTestValue(t *testing.T) string {
	t.Helper()
	value := make([]byte, 32)
	if _, err := rand.Read(value); err != nil {
		t.Fatalf("generate test secret: %v", err)
	}
	return base64.RawURLEncoding.EncodeToString(value)
}

func TestGetEnv_ReturnsDefaultWhenNotSet(t *testing.T) {
	key := "TEST_UNSET_VARIABLE_XYZ"
	if err := os.Unsetenv(key); err != nil {
		t.Fatalf("failed to unset env: %v", err)
	}

	result := getEnv(key, "default_value")

	assert.Equal(t, "default_value", result)
}

func TestGetEnv_ReturnsEnvValueWhenSet(t *testing.T) {
	key := "TEST_SET_VARIABLE_XYZ"
	expected := "custom_value"
	if err := os.Setenv(key, expected); err != nil {
		t.Fatalf("failed to set env: %v", err)
	}
	defer func() {
		if err := os.Unsetenv(key); err != nil {
			t.Errorf("failed to unset env: %v", err)
		}
	}()

	result := getEnv(key, "default_value")

	assert.Equal(t, expected, result)
}

func TestGetEnvInt_ReturnsDefaultWhenNotSet(t *testing.T) {
	key := "TEST_UNSET_INT_XYZ"
	if err := os.Unsetenv(key); err != nil {
		t.Fatalf("failed to unset env: %v", err)
	}

	result := getEnvInt(key, 42)

	assert.Equal(t, 42, result)
}

func TestGetEnvInt_ReturnsDefaultWhenEmpty(t *testing.T) {
	key := "TEST_EMPTY_INT_XYZ"
	if err := os.Setenv(key, ""); err != nil {
		t.Fatalf("failed to set env: %v", err)
	}
	defer func() {
		if err := os.Unsetenv(key); err != nil {
			t.Errorf("failed to unset env: %v", err)
		}
	}()

	result := getEnvInt(key, 100)

	assert.Equal(t, 100, result)
}

func TestGetEnvInt_ParsesValidInteger(t *testing.T) {
	key := "TEST_VALID_INT_XYZ"
	if err := os.Setenv(key, "200"); err != nil {
		t.Fatalf("failed to set env: %v", err)
	}
	defer func() {
		if err := os.Unsetenv(key); err != nil {
			t.Errorf("failed to unset env: %v", err)
		}
	}()

	result := getEnvInt(key, 0)

	assert.Equal(t, 200, result)
}

func TestGetEnvInt_ReturnsDefaultOnInvalidInteger(t *testing.T) {
	key := "TEST_INVALID_INT_XYZ"
	if err := os.Setenv(key, "not_a_number"); err != nil {
		t.Fatalf("failed to set env: %v", err)
	}
	defer func() {
		if err := os.Unsetenv(key); err != nil {
			t.Errorf("failed to unset env: %v", err)
		}
	}()

	result := getEnvInt(key, 99)

	assert.Equal(t, 99, result)
}

func TestGetEnvInt_ParsesNegativeInteger(t *testing.T) {
	key := "TEST_NEGATIVE_INT_XYZ"
	if err := os.Setenv(key, "-50"); err != nil {
		t.Fatalf("failed to set env: %v", err)
	}
	defer func() {
		if err := os.Unsetenv(key); err != nil {
			t.Errorf("failed to unset env: %v", err)
		}
	}()

	result := getEnvInt(key, 0)

	assert.Equal(t, -50, result)
}

func TestGetEnvInt_ParsesZero(t *testing.T) {
	key := "TEST_ZERO_INT_XYZ"
	if err := os.Setenv(key, "0"); err != nil {
		t.Fatalf("failed to set env: %v", err)
	}
	defer func() {
		if err := os.Unsetenv(key); err != nil {
			t.Errorf("failed to unset env: %v", err)
		}
	}()

	result := getEnvInt(key, 999)

	assert.Equal(t, 0, result)
}

func TestLoadFromEnvironment_TrustedProxiesDefaultToEmpty(t *testing.T) {
	t.Setenv("GATEWAY_TRUSTED_PROXIES", "")

	cfg, err := loadFromEnvironmentChecked()
	require.NoError(t, err)

	assert.Empty(t, cfg.TrustedProxies)
}

func TestLoadFromEnvironment_ParsesExplicitTrustedProxies(t *testing.T) {
	t.Setenv("GATEWAY_TRUSTED_PROXIES", " 172.28.4.0/28,10.30.0.12 ")

	cfg, err := loadFromEnvironmentChecked()
	require.NoError(t, err)

	assert.Equal(t, []string{"172.28.4.0/28", "10.30.0.12"}, cfg.TrustedProxies)
}

func TestLoad_ReturnsConfigWithValidEnv(t *testing.T) {
	// Save original env
	originalJWT := os.Getenv("JWT_SECRET")
	originalBackend := os.Getenv("BACKEND_URL")
	originalPort := os.Getenv("GATEWAY_PORT")
	originalRedis := os.Getenv("REDIS_URL")
	originalRevocationRedis := os.Getenv("REVOCATION_REDIS_URL")
	originalAudience := os.Getenv("JWT_AUDIENCE")
	originalIssuer := os.Getenv("JWT_ISSUER")
	originalFileProc := os.Getenv("FILE_PROCESSOR_ADDR")
	originalRPS := os.Getenv("RATE_LIMIT_RPS")
	originalBurst := os.Getenv("RATE_LIMIT_BURST")

	defer func() {
		restoreEnv(t, "JWT_SECRET", originalJWT)
		restoreEnv(t, "BACKEND_URL", originalBackend)
		restoreEnv(t, "GATEWAY_PORT", originalPort)
		restoreEnv(t, "REDIS_URL", originalRedis)
		restoreEnv(t, "REVOCATION_REDIS_URL", originalRevocationRedis)
		restoreEnv(t, "JWT_AUDIENCE", originalAudience)
		restoreEnv(t, "JWT_ISSUER", originalIssuer)
		restoreEnv(t, "FILE_PROCESSOR_ADDR", originalFileProc)
		restoreEnv(t, "RATE_LIMIT_RPS", originalRPS)
		restoreEnv(t, "RATE_LIMIT_BURST", originalBurst)
	}()

	if err := os.Setenv("JWT_SECRET", "test-secret-key"); err != nil {
		t.Fatalf("failed to set env: %v", err)
	}
	if err := os.Setenv("BACKEND_URL", "http://test-backend:8000"); err != nil {
		t.Fatalf("failed to set env: %v", err)
	}
	if err := os.Setenv("GATEWAY_PORT", "9090"); err != nil {
		t.Fatalf("failed to set env: %v", err)
	}
	if err := os.Setenv("REDIS_URL", "redis://test-redis:6379"); err != nil {
		t.Fatalf("failed to set env: %v", err)
	}
	if err := os.Setenv("REVOCATION_REDIS_URL", "redis://security-redis:6379/0"); err != nil {
		t.Fatalf("failed to set env: %v", err)
	}
	if err := os.Setenv("JWT_AUDIENCE", "gateway-api"); err != nil {
		t.Fatalf("failed to set env: %v", err)
	}
	if err := os.Setenv("JWT_ISSUER", "  https://issuer.example  "); err != nil {
		t.Fatalf("failed to set env: %v", err)
	}
	if err := os.Setenv("FILE_PROCESSOR_ADDR", "test-processor:50051"); err != nil {
		t.Fatalf("failed to set env: %v", err)
	}
	if err := os.Setenv("RATE_LIMIT_RPS", "50"); err != nil {
		t.Fatalf("failed to set env: %v", err)
	}
	if err := os.Setenv("RATE_LIMIT_BURST", "100"); err != nil {
		t.Fatalf("failed to set env: %v", err)
	}

	cfg, err := Load()
	assert.NoError(t, err)
	assert.NotNil(t, cfg)
	assert.Equal(t, "9090", cfg.Port)
	assert.Equal(t, "http://test-backend:8000", cfg.BackendURL)
	assert.Equal(t, "redis://test-redis:6379", cfg.RedisURL)
	assert.Equal(t, "redis://security-redis:6379/0", cfg.RevocationRedisURL)
	assert.Equal(t, "test-secret-key", cfg.JWTSecret)
	assert.Equal(t, "gateway-api", cfg.JWTAudience)
	assert.Equal(t, "https://issuer.example", cfg.JWTIssuer)
	assert.Equal(t, "test-processor:50051", cfg.FileProcessorAddr)
	assert.Equal(t, 50, cfg.RateLimitRPS)
	assert.Equal(t, 100, cfg.RateLimitBurst)
}

func TestLoad_UsesDefaultValuesWithJWTSet(t *testing.T) {
	originalJWT := os.Getenv("JWT_SECRET")
	originalBackend := os.Getenv("BACKEND_URL")
	originalPort := os.Getenv("GATEWAY_PORT")
	originalRevocationRedis := os.Getenv("REVOCATION_REDIS_URL")
	originalIssuer := os.Getenv("JWT_ISSUER")
	originalEnvironment := os.Getenv("VITE_ENVIRONMENT")

	defer func() {
		restoreEnv(t, "JWT_SECRET", originalJWT)
		restoreEnv(t, "BACKEND_URL", originalBackend)
		restoreEnv(t, "GATEWAY_PORT", originalPort)
		restoreEnv(t, "REVOCATION_REDIS_URL", originalRevocationRedis)
		restoreEnv(t, "JWT_ISSUER", originalIssuer)
		restoreEnv(t, "VITE_ENVIRONMENT", originalEnvironment)
	}()

	if err := os.Setenv("JWT_SECRET", "required-secret"); err != nil {
		t.Fatalf("failed to set env: %v", err)
	}
	if err := os.Unsetenv("GATEWAY_PORT"); err != nil {
		t.Fatalf("failed to unset env: %v", err)
	}
	if err := os.Unsetenv("BACKEND_URL"); err != nil {
		t.Fatalf("failed to unset env: %v", err)
	}
	if err := os.Unsetenv("REVOCATION_REDIS_URL"); err != nil {
		t.Fatalf("failed to unset env: %v", err)
	}
	if err := os.Unsetenv("JWT_ISSUER"); err != nil {
		t.Fatalf("failed to unset env: %v", err)
	}
	if err := os.Setenv("VITE_ENVIRONMENT", "development"); err != nil {
		t.Fatalf("failed to set environment: %v", err)
	}

	cfg, err := Load()
	assert.NoError(t, err)
	assert.Equal(t, "8080", cfg.Port)
	assert.Equal(t, "http://backend:8000", cfg.BackendURL)
	assert.Equal(t, "redis://redis:6379/0", cfg.RevocationRedisURL)
	assert.Equal(t, "university-ecosystem-api", cfg.JWTAudience)
	assert.Equal(t, defaultJWTIssuer, cfg.JWTIssuer)
	assert.Equal(t, 100, cfg.RateLimitRPS)
	assert.Equal(t, 200, cfg.RateLimitBurst)
}

func TestLoad_ReturnsErrorWhenJWTSecretMissing(t *testing.T) {
	originalJWT := os.Getenv("JWT_SECRET")
	if err := os.Unsetenv("JWT_SECRET"); err != nil {
		t.Fatalf("failed to unset env: %v", err)
	}
	defer restoreEnv(t, "JWT_SECRET", originalJWT)

	cfg, err := Load()
	assert.Error(t, err)
	assert.Nil(t, cfg)
	assert.Contains(t, err.Error(), "JWT_SECRET")
}

func TestLoad_TrimsWhitespaceRedisURLAndDefaultsBlank(t *testing.T) {
	t.Setenv("JWT_SECRET", "required-secret")
	t.Setenv("REDIS_URL", "   ")

	cfg, err := Load()
	require.NoError(t, err)
	require.NotNil(t, cfg)
	assert.Equal(t, "redis://redis:6379/3", cfg.RedisURL)

	t.Setenv("REDIS_URL", "  redis://custom-redis:6379/3  ")

	cfg, err = Load()
	require.NoError(t, err)
	require.NotNil(t, cfg)
	assert.Equal(t, "redis://custom-redis:6379/3", cfg.RedisURL)
}

func TestLoad_ReturnsErrorWhenRevocationRedisURLIsWhitespace(t *testing.T) {
	t.Setenv("JWT_SECRET", "required-secret")
	t.Setenv("REVOCATION_REDIS_URL", "   ")

	cfg, err := Load()

	assert.Error(t, err)
	assert.Nil(t, cfg)
	if err != nil {
		assert.Contains(t, err.Error(), "REVOCATION_REDIS_URL")
	}
}

func TestLoad_ReturnsErrorWhenRevocationRedisURLIsExplicitlyEmpty(t *testing.T) {
	t.Setenv("JWT_SECRET", "required-secret")
	t.Setenv("REVOCATION_REDIS_URL", "")

	cfg, err := Load()

	assert.Error(t, err)
	assert.Nil(t, cfg)
	if err != nil {
		assert.Contains(t, err.Error(), "REVOCATION_REDIS_URL")
	}
}

func TestLoad_RequiresJWTIssuerInRelease(t *testing.T) {
	t.Setenv("JWT_SECRET", "required-secret")
	t.Setenv("VITE_ENVIRONMENT", "production")
	originalIssuer, issuerSet := os.LookupEnv("JWT_ISSUER")
	t.Cleanup(func() {
		if issuerSet {
			_ = os.Setenv("JWT_ISSUER", originalIssuer)
		} else {
			_ = os.Unsetenv("JWT_ISSUER")
		}
	})
	if err := os.Unsetenv("JWT_ISSUER"); err != nil {
		t.Fatalf("failed to unset env: %v", err)
	}

	cfg, err := Load()
	require.ErrorContains(t, err, "JWT_ISSUER")
	require.Nil(t, cfg)
}

func TestLoad_RejectsInvalidJWTIssuer(t *testing.T) {
	t.Setenv("JWT_SECRET", "required-secret")
	t.Setenv("VITE_ENVIRONMENT", "development")
	t.Setenv("JWT_ISSUER", "invalid\nissuer")

	cfg, err := Load()
	require.ErrorContains(t, err, "JWT_ISSUER")
	require.Nil(t, cfg)
}

func TestLoad_ReturnsErrorWhenJWTAudienceIsWhitespace(t *testing.T) {
	t.Setenv("JWT_SECRET", "required-secret")
	t.Setenv("JWT_AUDIENCE", "   ")

	cfg, err := Load()

	assert.Error(t, err)
	assert.Nil(t, cfg)
	if err != nil {
		assert.Contains(t, err.Error(), "JWT_AUDIENCE")
	}
}

func TestConfig_StructFields(t *testing.T) {
	cfg := Config{
		Port:               "8080",
		BackendURL:         "http://localhost:8000",
		RedisURL:           "redis://localhost:6379",
		RevocationRedisURL: "redis://localhost:6379/0",
		JWTSecret:          "secret",
		JWTIssuer:          defaultJWTIssuer,
		FileProcessorAddr:  "localhost:50051",
		RateLimitRPS:       100,
		RateLimitBurst:     200,
	}

	assert.Equal(t, "8080", cfg.Port)
	assert.Equal(t, "http://localhost:8000", cfg.BackendURL)
	assert.Equal(t, "redis://localhost:6379", cfg.RedisURL)
	assert.Equal(t, "redis://localhost:6379/0", cfg.RevocationRedisURL)
	assert.Equal(t, "secret", cfg.JWTSecret)
	assert.Equal(t, defaultJWTIssuer, cfg.JWTIssuer)
	assert.Equal(t, "localhost:50051", cfg.FileProcessorAddr)
	assert.Equal(t, 100, cfg.RateLimitRPS)
	assert.Equal(t, 200, cfg.RateLimitBurst)
}

func TestValidateConfigRejectsNonPositiveRateLimitSettings(t *testing.T) {
	tests := []struct {
		name  string
		rps   int
		burst int
		want  string
	}{
		{name: "zero requests per second", rps: 0, burst: 200, want: "RATE_LIMIT_RPS must be greater than zero"},
		{name: "negative requests per second", rps: -1, burst: 200, want: "RATE_LIMIT_RPS must be greater than zero"},
		{name: "zero burst", rps: 100, burst: 0, want: "RATE_LIMIT_BURST must be greater than zero"},
		{name: "negative burst", rps: 100, burst: -1, want: "RATE_LIMIT_BURST must be greater than zero"},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			cfg := Config{
				JWTSecret:          "test-secret",
				JWTAudience:        "gateway-api",
				RevocationRedisURL: "redis://security-redis:6379/0",
				RateLimitRPS:       tt.rps,
				RateLimitBurst:     tt.burst,
			}

			err := validateConfig(&cfg)
			assert.ErrorContains(t, err, tt.want)
		})
	}

	valid := Config{
		JWTSecret:          "test-secret",
		JWTAudience:        "gateway-api",
		RevocationRedisURL: "redis://security-redis:6379/0",
		RateLimitRPS:       100,
		RateLimitBurst:     200,
	}
	assert.NoError(t, validateConfig(&valid))
	assert.Equal(t, 100, valid.RateLimitRPS)
	assert.Equal(t, 200, valid.RateLimitBurst)
}

func restoreEnv(t *testing.T, key, value string) {
	t.Helper()
	if value == "" {
		if err := os.Unsetenv(key); err != nil {
			t.Errorf("failed to restore (unset) env %s: %v", key, err)
		}
	} else {
		if err := os.Setenv(key, value); err != nil {
			t.Errorf("failed to restore (set) env %s: %v", key, err)
		}
	}
}

// TestGetEnvFloat64 covers getEnvFloat64: unset/empty → default, valid float
// parse, and the parse-error warn-path (previously uncovered). t.Setenv auto-
// restores via t.Cleanup, so there's no errcheck surface on os.Setenv.
func TestGetEnvFloat64(t *testing.T) {
	const key = "TEST_FLOAT64_XYZ"

	tests := []struct {
		name     string
		setEnv   bool
		envValue string
		def      float64
		want     float64
	}{
		{name: "unset returns default", setEnv: false, def: 1.0, want: 1.0},
		{name: "empty string returns default", setEnv: true, envValue: "", def: 0.5, want: 0.5},
		{name: "valid float is parsed", setEnv: true, envValue: "0.1", def: 1.0, want: 0.1},
		{name: "integer-looking float is parsed", setEnv: true, envValue: "2", def: 1.0, want: 2.0},
		{name: "negative float is parsed", setEnv: true, envValue: "-3.5", def: 1.0, want: -3.5},
		{name: "parse error returns default (warn path)", setEnv: true, envValue: "not_a_float", def: 0.25, want: 0.25},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			if tc.setEnv {
				t.Setenv(key, tc.envValue)
			} else if err := os.Unsetenv(key); err != nil {
				t.Fatalf("failed to unset env: %v", err)
			}

			got := getEnvFloat64(key, tc.def)

			assert.Equal(t, tc.want, got)
		})
	}
}

// TestGetEnvSlice covers getEnvSlice: unset/empty → default, comma-split with
// per-part TrimSpace + skip-empty, and the all-empty-after-trim fallback
// (previously uncovered). The "whitespace is NOT a separator" case pins the
// strings.Split(s, ",") contract (guards against a future strings.Fields swap).
func TestGetEnvSlice(t *testing.T) {
	const key = "TEST_SLICE_XYZ"

	tests := []struct {
		name     string
		setEnv   bool
		envValue string
		def      []string
		want     []string
	}{
		{name: "unset returns default", setEnv: false, def: []string{"a", "b"}, want: []string{"a", "b"}},
		{name: "empty string returns default", setEnv: true, envValue: "", def: []string{"x"}, want: []string{"x"}},
		{name: "single item is trimmed", setEnv: true, envValue: "  one  ", def: []string{"fallback"}, want: []string{"one"}},
		{name: "comma-separated items split and trimmed", setEnv: true, envValue: "a, b ,c", def: []string{"fallback"}, want: []string{"a", "b", "c"}},
		{name: "empty-after-trim parts are skipped", setEnv: true, envValue: "a,,  ,b", def: []string{"fallback"}, want: []string{"a", "b"}},
		{name: "all-empty-after-trim returns default", setEnv: true, envValue: " , ,  ", def: []string{"fallback-1", "fallback-2"}, want: []string{"fallback-1", "fallback-2"}},
		{name: "whitespace is not a separator (only comma)", setEnv: true, envValue: "alpha beta", def: []string{"fallback"}, want: []string{"alpha beta"}},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			if tc.setEnv {
				t.Setenv(key, tc.envValue)
			} else if err := os.Unsetenv(key); err != nil {
				t.Fatalf("failed to unset env: %v", err)
			}

			got := getEnvSlice(key, tc.def)

			assert.Equal(t, tc.want, got)
		})
	}
}

func TestLoad_JWKSRefreshIntervalFallback(t *testing.T) {
	originalJWT := os.Getenv("JWT_SECRET")
	originalBackend := os.Getenv("BACKEND_URL")
	originalJWKSEnd := os.Getenv("JWKS_ENDPOINT")
	originalJWKSRefresh := os.Getenv("JWKS_REFRESH_INTERVAL")
	defer func() {
		restoreEnv(t, "JWT_SECRET", originalJWT)
		restoreEnv(t, "BACKEND_URL", originalBackend)
		restoreEnv(t, "JWKS_ENDPOINT", originalJWKSEnd)
		restoreEnv(t, "JWKS_REFRESH_INTERVAL", originalJWKSRefresh)
	}()

	t.Setenv("JWT_SECRET", "secret")
	t.Setenv("JWKS_ENDPOINT", "http://auth/jwks")
	t.Setenv("JWKS_REFRESH_INTERVAL", "-10")

	cfg, err := Load()
	assert.NoError(t, err)
	assert.NotNil(t, cfg)
	assert.Equal(t, 300, cfg.JWKSRefreshInterval)
}

func TestLoad_WsHubURLDefault(t *testing.T) {
	t.Setenv("JWT_SECRET", "test-secret-at-least-32-chars-long")

	cfg, err := Load()
	assert.NoError(t, err)
	assert.Equal(t, "http://ws-hub:8081", cfg.WsHubURL)
}

func TestLoad_ReadsFileProcessingCapabilitySecret(t *testing.T) {
	t.Setenv("JWT_SECRET", "test-secret-at-least-32-chars-long")
	t.Setenv("FILE_PROCESSING_CAPABILITY_SECRET", "6d4b4a4a-fd2f-4a74-a63a-746cc0f244f1/qX8!") // pragma: allowlist secret

	cfg, err := Load()

	assert.NoError(t, err)
	assert.Equal(t, "6d4b4a4a-fd2f-4a74-a63a-746cc0f244f1/qX8!", cfg.FileProcessingCapabilitySecret)
}

func TestLoad_ReleaseGRPCTLSRequiresConventionalMTLSFiles(t *testing.T) {
	required := map[string]string{
		"GRPC_CA_FILE":             "GRPC_CA_FILE",
		"GRPC_CLIENT_CERT_FILE":    "GRPC_CLIENT_CERT_FILE",
		"GRPC_CLIENT_KEY_FILE":     "GRPC_CLIENT_KEY_FILE",
		"GRPC_SERVER_NAME":         "GRPC_SERVER_NAME",
		"GRPC_CLIENT_IDENTITY_URI": "GRPC_CLIENT_IDENTITY_URI",
	}
	// SPIFFE covers the backend hops only; the gRPC files are checked either way.
	cases := map[[2]string]string{}
	for missing, expected := range required {
		cases[[2]string{missing, "false"}] = expected
		cases[[2]string{missing, "true"}] = expected
	}
	for key, expected := range cases {
		missing, spiffeEnabled := key[0], key[1]
		t.Run(missing+"/spiffe="+spiffeEnabled, func(t *testing.T) {
			t.Setenv("JWT_SECRET", "test-secret-at-least-32-chars-long")
			t.Setenv("JWT_ISSUER", "https://issuer.example")
			t.Setenv("INTERNAL_HMAC_SECRET", "6d4b4a4a-fd2f-4a74-a63a-746cc0f244f1/qX8!")              // pragma: allowlist secret
			t.Setenv("FILE_PROCESSING_CAPABILITY_SECRET", "6d4b4a4a-fd2f-4a74-a63a-746cc0f244f1/qX8!") // pragma: allowlist secret
			t.Setenv("VITE_ENVIRONMENT", "staging")
			t.Setenv("GRPC_USE_TLS", "true")
			t.Setenv("SPIFFE_ENABLED", spiffeEnabled)
			// SPIFFE_ENABLED also demands an https backend.
			t.Setenv("BACKEND_URL", "https://backend:8000")
			for name := range required {
				t.Setenv(name, "/run/secrets/internal-grpc-mtls/value")
			}
			t.Setenv("GRPC_SERVER_NAME", "file-processor.university.svc")
			t.Setenv("GRPC_CLIENT_IDENTITY_URI", "spiffe://university.ecosystem/ns/university-ecosystem/sa/gateway")
			t.Setenv(missing, "")

			cfg, err := Load()

			assert.Nil(t, cfg)
			assert.ErrorContains(t, err, expected)
		})
	}
}

func TestLoad_DevelopmentAllowsPlaintextGRPCWithoutMTLSFiles(t *testing.T) {
	t.Setenv("JWT_SECRET", "test-secret-at-least-32-chars-long")
	t.Setenv("VITE_ENVIRONMENT", "development")
	t.Setenv("GRPC_USE_TLS", "false")
	t.Setenv("SPIFFE_ENABLED", "false")
	for _, name := range []string{
		"GRPC_CA_FILE", "GRPC_CLIENT_CERT_FILE", "GRPC_CLIENT_KEY_FILE", "GRPC_SERVER_NAME",
	} {
		t.Setenv(name, "")
	}

	cfg, err := Load()

	assert.NoError(t, err)
	assert.NotNil(t, cfg)
}

func TestValidateGRPCClientIdentityURIRejectsNonCanonicalValues(t *testing.T) {
	for name, value := range map[string]string{
		"empty":         "",
		"wrong scheme":  "https://university.ecosystem/ns/university-ecosystem/sa/gateway",
		"query":         "spiffe://university.ecosystem/ns/university-ecosystem/sa/gateway?alias=true",
		"percent alias": "spiffe://university.ecosystem/ns/university-ecosystem/sa/gate%77ay",
	} {
		t.Run(name, func(t *testing.T) { assert.Error(t, ValidateGRPCClientIdentityURI(value)) })
	}
	assert.NoError(t, ValidateGRPCClientIdentityURI("spiffe://university.ecosystem/ns/university-ecosystem/sa/gateway"))
}

func TestLoad_ReleaseRejectsNonCanonicalGRPCClientIdentityURI(t *testing.T) {
	t.Setenv("JWT_SECRET", "test-secret-at-least-32-chars-long")
	t.Setenv("INTERNAL_HMAC_SECRET", "6d4b4a4a-fd2f-4a74-a63a-746cc0f244f1/qX8!")              // pragma: allowlist secret
	t.Setenv("FILE_PROCESSING_CAPABILITY_SECRET", "6d4b4a4a-fd2f-4a74-a63a-746cc0f244f1/qX8!") // pragma: allowlist secret
	t.Setenv("VITE_ENVIRONMENT", "staging")
	t.Setenv("JWT_ISSUER", "https://issuer.example")
	t.Setenv("GRPC_USE_TLS", "true")
	t.Setenv("SPIFFE_ENABLED", "false")
	t.Setenv("GRPC_CA_FILE", "/run/secrets/internal-grpc-mtls/ca.crt")
	t.Setenv("GRPC_CLIENT_CERT_FILE", "/run/secrets/internal-grpc-mtls/tls.crt")
	t.Setenv("GRPC_CLIENT_KEY_FILE", "/run/secrets/internal-grpc-mtls/tls.key")
	t.Setenv("GRPC_SERVER_NAME", "file-processor.university.svc")
	t.Setenv("GRPC_CLIENT_IDENTITY_URI", "https://example.test/gateway")

	cfg, err := Load()

	assert.Nil(t, cfg)
	assert.ErrorContains(t, err, "GRPC_CLIENT_IDENTITY_URI")
}

func TestLoad_ReleaseRejectsPlaintextGRPC(t *testing.T) {
	t.Setenv("JWT_SECRET", "test-secret-at-least-32-chars-long")
	t.Setenv("INTERNAL_HMAC_SECRET", "6d4b4a4a-fd2f-4a74-a63a-746cc0f244f1/qX8!")              // pragma: allowlist secret
	t.Setenv("FILE_PROCESSING_CAPABILITY_SECRET", "6d4b4a4a-fd2f-4a74-a63a-746cc0f244f1/qX8!") // pragma: allowlist secret
	t.Setenv("VITE_ENVIRONMENT", "production")
	t.Setenv("JWT_ISSUER", "https://issuer.example")
	t.Setenv("GRPC_USE_TLS", "false")

	cfg, err := Load()

	assert.Nil(t, cfg)
	assert.ErrorContains(t, err, "GRPC_USE_TLS=true")
}

func TestValidateInternalHMACSecretRejectsPredictableValues(t *testing.T) {
	for name, value := range map[string]string{
		"short":          "too-short",
		"single byte":    strings.Repeat("a", 32),
		"repeated block": strings.Repeat("abcd", 8),
		"placeholder":    "internal-hmac-secret-012345678901",
	} {
		t.Run(name, func(t *testing.T) {
			err := validateStrongSecret("INTERNAL_HMAC_SECRET", value)
			if assert.ErrorContains(t, err, "INTERNAL_HMAC_SECRET") {
				assert.NotContains(t, err.Error(), value)
			}
		})
	}

	assert.NoError(t, validateStrongSecret("INTERNAL_HMAC_SECRET", randomStrongTestValue(t)))
}

func TestValidateConfigRequiresStrongInternalHMACSecretInRelease(t *testing.T) {
	base := Config{
		JWTSecret:                      "jwt-secret",
		JWTAudience:                    "university-ecosystem-api",
		JWTIssuer:                      defaultJWTIssuer,
		RevocationRedisURL:             "redis://revocation:6379/0",
		RateLimitRPS:                   100,
		RateLimitBurst:                 200,
		Environment:                    "production",
		GrpcUseTLS:                     true,
		SpiffeEnabled:                  true,
		BackendURL:                     "https://backend:8000",
		GRPCCAFile:                     "/run/secrets/internal-grpc-mtls/ca.crt",
		GRPCClientCertFile:             "/run/secrets/internal-grpc-mtls/tls.crt",
		GRPCClientKeyFile:              "/run/secrets/internal-grpc-mtls/tls.key",
		GRPCServerName:                 "file-processor",
		GRPCClientIdentityURI:          "spiffe://university.ecosystem/ns/default/sa/gateway",
		BackendSpiffeID:                "spiffe://university.ecosystem/ns/default/sa/app",
		FileProcessingCapabilitySecret: randomStrongTestValue(t),
	}

	weak := base
	weak.InternalHMACSecret = strings.Repeat("a", 32)
	assert.ErrorContains(t, validateConfig(&weak), "INTERNAL_HMAC_SECRET")

	valid := base
	validValue := randomStrongTestValue(t)
	valid.InternalHMACSecret = " " + validValue + " "
	assert.NoError(t, validateConfig(&valid))
	assert.Equal(t, validValue, valid.InternalHMACSecret)

	development := base
	development.Environment = "development"
	development.InternalHMACSecret = "dev-secret" // pragma: allowlist secret
	assert.NoError(t, validateConfig(&development))
}

func TestValidateFileProcessingCapabilitySecretRejectsPredictableValues(t *testing.T) {
	for name, value := range map[string]string{
		"short":          "too-short",
		"single byte":    strings.Repeat("a", 32),
		"repeated block": strings.Repeat("abcd", 8),
		"placeholder":    "file-processing-capability-secret-012345",
	} {
		t.Run(name, func(t *testing.T) {
			err := validateStrongSecret("FILE_PROCESSING_CAPABILITY_SECRET", value)
			if assert.ErrorContains(t, err, "FILE_PROCESSING_CAPABILITY_SECRET") {
				assert.NotContains(t, err.Error(), value)
			}
		})
	}
	assert.NoError(t, validateStrongSecret("FILE_PROCESSING_CAPABILITY_SECRET", randomStrongTestValue(t)))
}

func TestValidateConfigRequiresFileProcessingCapabilitySecretInRelease(t *testing.T) {
	base := Config{
		JWTSecret:                      "jwt-secret",
		JWTAudience:                    "university-ecosystem-api",
		JWTIssuer:                      defaultJWTIssuer,
		RevocationRedisURL:             "redis://revocation:6379/0",
		RateLimitRPS:                   100,
		RateLimitBurst:                 200,
		Environment:                    "production",
		GrpcUseTLS:                     true,
		SpiffeEnabled:                  true,
		BackendURL:                     "https://backend:8000",
		GRPCCAFile:                     "/run/secrets/internal-grpc-mtls/ca.crt",
		GRPCClientCertFile:             "/run/secrets/internal-grpc-mtls/tls.crt",
		GRPCClientKeyFile:              "/run/secrets/internal-grpc-mtls/tls.key",
		GRPCServerName:                 "file-processor",
		GRPCClientIdentityURI:          "spiffe://university.ecosystem/ns/default/sa/gateway",
		BackendSpiffeID:                "spiffe://university.ecosystem/ns/default/sa/app",
		InternalHMACSecret:             randomStrongTestValue(t),
		FileProcessingCapabilitySecret: "", // deliberately missing
	}
	assert.ErrorContains(t, validateConfig(&base), "FILE_PROCESSING_CAPABILITY_SECRET")

	fileProcessingValue := randomStrongTestValue(t)
	base.FileProcessingCapabilitySecret = " " + fileProcessingValue + " "
	assert.NoError(t, validateConfig(&base))
	assert.Equal(t, fileProcessingValue, base.FileProcessingCapabilitySecret)
}

func TestLoad_FileProcessingIsEnabledUnlessSwitchedOff(t *testing.T) {
	for value, disabled := range map[string]bool{"": false, "true": false, "false": true, " false ": true} {
		t.Run("value="+value, func(t *testing.T) {
			t.Setenv("JWT_SECRET", "required-secret")
			t.Setenv("VITE_ENVIRONMENT", "development")
			t.Setenv("FILE_PROCESSING_ENABLED", value)

			cfg, err := Load()

			require.NoError(t, err)
			assert.Equal(t, disabled, cfg.FileProcessingDisabled)
		})
	}
}

func TestLoad_RejectsAFileProcessingSwitchThatIsNotABoolean(t *testing.T) {
	for _, value := range []string{"no", "off", "flase"} {
		t.Run(value, func(t *testing.T) {
			t.Setenv("JWT_SECRET", "required-secret")
			t.Setenv("VITE_ENVIRONMENT", "development")
			t.Setenv("FILE_PROCESSING_ENABLED", value)

			cfg, err := Load()

			assert.Nil(t, cfg)
			assert.ErrorContains(t, err, "FILE_PROCESSING_ENABLED")
		})
	}
}

// A release deployment without the file processor opens no gRPC connection, so
// it needs no gRPC client certificate.
func TestLoad_ReleaseWithoutFileProcessingNeedsNoGRPCClientFiles(t *testing.T) {
	for _, environment := range []string{"staging", "production"} {
		t.Run(environment, func(t *testing.T) {
			t.Setenv("JWT_SECRET", randomStrongTestValue(t))
			t.Setenv("JWT_ISSUER", "https://issuer.example")
			t.Setenv("INTERNAL_HMAC_SECRET", randomStrongTestValue(t))
			t.Setenv("FILE_PROCESSING_CAPABILITY_SECRET", randomStrongTestValue(t))
			t.Setenv("VITE_ENVIRONMENT", environment)
			t.Setenv("GRPC_USE_TLS", "true")
			t.Setenv("SPIFFE_ENABLED", "false")
			for _, name := range []string{
				"GRPC_CA_FILE", "GRPC_CLIENT_CERT_FILE", "GRPC_CLIENT_KEY_FILE",
				"GRPC_SERVER_NAME", "GRPC_CLIENT_IDENTITY_URI",
			} {
				t.Setenv(name, "")
			}
			t.Setenv("FILE_PROCESSING_ENABLED", "false")

			cfg, err := Load()

			require.NoError(t, err)
			assert.True(t, cfg.FileProcessingDisabled)
		})
	}
}

func TestLoad_RejectsUnknownEnvironment(t *testing.T) {
	for _, env := range []string{"prod", "stage", "   "} {
		t.Run("rejects/"+env, func(t *testing.T) {
			t.Setenv("JWT_SECRET", randomStrongTestValue(t))
			t.Setenv("VITE_ENVIRONMENT", env)

			cfg, err := Load()

			assert.Nil(t, cfg)
			assert.ErrorContains(t, err, "VITE_ENVIRONMENT")
		})
	}
	for _, env := range []string{"test", "testing"} {
		t.Run("accepts/"+env, func(t *testing.T) {
			t.Setenv("JWT_SECRET", randomStrongTestValue(t))
			t.Setenv("VITE_ENVIRONMENT", env)

			cfg, err := Load()

			require.NoError(t, err)
			require.NotNil(t, cfg)
		})
	}
}
