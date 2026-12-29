package config

import (
	"errors"
	"os"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
)

const validProcessingCapabilitySecret = "6d4b4a4a-fd2f-4a74-a63a-746cc0f244f1/qX8!" // pragma: allowlist secret

// Use FP_ prefix — SetEnvPrefix("FP") in Load() requires it.
func TestLoad_ReturnsDefaultValues(t *testing.T) {
	fpEnvVars := []string{
		"FP_GRPC_PORT", "FP_METRICS_PORT", "FP_NATS_URL",
		"FP_TEMPORAL_HOST", "FP_MINIO_BUCKET", "FP_MINIO_ENDPOINT",
		"FP_MINIO_ACCESS_KEY", "FP_MINIO_SECRET_KEY", "FP_MINIO_SECURE",
		"FP_TEMPORAL_TLS_DISABLED", "FP_ENVIRONMENT",
		"FP_JWT_AUDIENCE", "FP_JWT_ISSUER", "FP_JWKS_URL",
		"FP_JWKS_REFRESH_INTERVAL", "FP_JWT_ACTIVE_KID", "FP_REVOCATION_REDIS_URL",
		"FP_MAX_CONCURRENT_ACTIVITIES",
	}
	originalEnvVars := make(map[string]string, len(fpEnvVars))
	for _, key := range fpEnvVars {
		originalEnvVars[key] = os.Getenv(key)
	}
	defer func() {
		for key, value := range originalEnvVars {
			if value == "" {
				assert.NoError(t, os.Unsetenv(key))
			} else {
				assert.NoError(t, os.Setenv(key, value))
			}
		}
	}()

	for key := range originalEnvVars {
		assert.NoError(t, os.Unsetenv(key))
	}

	t.Setenv("FP_JWT_SECRET", "dummy-secret-value-for-testing-purposes-only")
	cfg, err := Load()
	assert.NoError(t, err)

	assert.Equal(t, "50051", cfg.GRPCPort)
	assert.Equal(t, "8080", cfg.MetricsPort)
	assert.Equal(t, "nats://nats:4222", cfg.NatsURL)
	assert.Equal(t, "temporal:7233", cfg.TemporalHost)
	assert.Equal(t, "uploads", cfg.MinioBucket)
	assert.Equal(t, "minio:9000", cfg.MinioEndpoint)
	assert.Equal(t, "minioadmin", cfg.MinioAccessKey)
	assert.Equal(t, "minioadmin", cfg.MinioSecretKey)
	assert.False(t, cfg.MinioSecure)
	assert.True(t, cfg.TemporalTLSDisabled)
	assert.Equal(t, "development", cfg.Environment)
	assert.Equal(t, "university-ecosystem-api", cfg.JWTAudience)
	assert.Equal(t, "university-ecosystem", cfg.JWTIssuer)
	assert.Empty(t, cfg.JWKSURL)
	assert.Equal(t, defaultJWKSRefreshIntervalSeconds, cfg.JWKSRefreshInterval)
	assert.Equal(t, "primary", cfg.JWTActiveKID)
	assert.Empty(t, cfg.RevocationRedisURL)
	assert.Equal(t, 1, cfg.MaxConcurrentActivities)
}

// Use FP_ prefix — SetEnvPrefix("FP") in Load() requires it.
func TestLoad_ReadsEnvironmentVariables(t *testing.T) {
	t.Setenv("FP_GRPC_PORT", "9999")
	t.Setenv("FP_NATS_URL", "nats://custom:4222")
	t.Setenv("FP_JWT_SECRET", "dummy-secret-value-for-testing-purposes-only")
	t.Setenv("FP_JWT_AUDIENCE", "api.example")
	t.Setenv("FP_JWT_ISSUER", "https://issuer.example")
	t.Setenv("FP_JWKS_URL", "https://issuer.example/.well-known/jwks.json")
	t.Setenv("FP_JWKS_REFRESH_INTERVAL", "60")
	t.Setenv("FP_JWT_ACTIVE_KID", "release-2026")
	t.Setenv("FP_REVOCATION_REDIS_URL", "redis://:secret@revocation:6379/0")
	t.Setenv("FP_MAX_CONCURRENT_ACTIVITIES", "20")

	cfg, err := Load()
	assert.NoError(t, err)

	assert.Equal(t, "9999", cfg.GRPCPort)
	assert.Equal(t, "nats://custom:4222", cfg.NatsURL)
	assert.Equal(t, "api.example", cfg.JWTAudience)
	assert.Equal(t, "https://issuer.example", cfg.JWTIssuer)
	assert.Equal(t, "https://issuer.example/.well-known/jwks.json", cfg.JWKSURL)
	assert.Equal(t, 60, cfg.JWKSRefreshInterval)
	assert.Equal(t, "release-2026", cfg.JWTActiveKID)
	assert.Equal(t, "redis://:secret@revocation:6379/0", cfg.RevocationRedisURL)
	assert.Equal(t, 20, cfg.MaxConcurrentActivities)
}

func TestValidateJWKSConfigRejectsUnsafeEndpointAndInterval(t *testing.T) {
	for name, endpoint := range map[string]string{
		"relative":      "backend/jwks",
		"credentials":   "https://user:password@backend/jwks", // pragma: allowlist secret; inert URL parser fixture
		"query":         "https://backend/jwks?token=secret",
		"fragment":      "https://backend/jwks#fragment",
		"unsupported":   "ftp://backend/jwks",
		"missing host":  "https:///jwks",
		"leading space": " https://backend/jwks",
		"newline":       "https://backend/jwks\n",
	} {
		t.Run(name, func(t *testing.T) {
			cfg := &Config{JWKSURL: endpoint}
			assert.ErrorContains(t, validateJWKSConfig(cfg), "FP_JWKS_URL")
		})
	}

	tooLong := &Config{JWKSRefreshInterval: maxJWKSRefreshIntervalSeconds + 1}
	assert.ErrorContains(t, validateJWKSConfig(tooLong), "FP_JWKS_REFRESH_INTERVAL")
	defaulted := &Config{JWKSRefreshInterval: 0, JWTActiveKID: ""}
	assert.NoError(t, validateJWKSConfig(defaulted))
	assert.Equal(t, defaultJWKSRefreshIntervalSeconds, defaulted.JWKSRefreshInterval)
	assert.Equal(t, "primary", defaulted.JWTActiveKID)

	for name, kid := range map[string]string{
		"too long": strings.Repeat("k", maxJWTActiveKIDLength+1),
		"newline":  "release\nkid",
	} {
		t.Run("kid "+name, func(t *testing.T) {
			assert.ErrorContains(t, validateJWKSConfig(&Config{JWTActiveKID: kid}), "FP_JWT_ACTIVE_KID")
		})
	}
	assert.ErrorContains(t, validateJWKSConfig(nil), "configuration is nil")
}

func TestLoad_MissingCredentials(t *testing.T) {
	t.Setenv("FP_MINIO_ACCESS_KEY", "")
	_, err := Load()
	assert.Error(t, err)

	t.Setenv("FP_MINIO_ACCESS_KEY", "access")
	t.Setenv("FP_MINIO_SECRET_KEY", "")
	_, err = Load()
	assert.Error(t, err)
}

func TestLoad_MissingJWTSecretAndRSAPublicKey(t *testing.T) {
	t.Setenv("FP_JWT_SECRET", "")
	t.Setenv("FP_RSA_PUBLIC_KEY_PEM", "")
	t.Setenv("FP_RSA_PUBLIC_KEY_FILE", "")
	t.Setenv("FP_JWKS_URL", "")
	_, err := Load()
	assert.Error(t, err)
	assert.Contains(t, err.Error(), "FP_RSA_PUBLIC_KEY_FILE")
}

func TestValidateConfig_AllowsJWKSOnlyReleaseTrustRoot(t *testing.T) {
	cfg := &Config{
		JWKSURL:                    "https://backend.example/.well-known/jwks.json",
		JWKSRefreshInterval:        300,
		JWTActiveKID:               "primary",
		Environment:                "staging",
		MinioAccessKey:             "access",
		MinioSecretKey:             "secret",
		MinioSecure:                true,
		TemporalTLSDisabled:        false,
		OTLPInsecure:               false,
		ProcessingCapabilitySecret: validProcessingCapabilitySecret,
		GRPCTLSCertFile:            "/run/secrets/internal-grpc-mtls/tls.crt",
		GRPCTLSKeyFile:             "/run/secrets/internal-grpc-mtls/tls.key",
		GRPCClientCAFile:           "/run/secrets/internal-grpc-mtls/ca.crt",
		GRPCAllowedClientURIs:      []string{"spiffe://university.ecosystem/ns/university-ecosystem/sa/gateway"},
	}

	assert.NoError(t, validateConfig(cfg))
	assert.Empty(t, cfg.JWTSecret)
}

func TestLoad_JWKSOnlyIsAcceptedAsRS256TrustRoot(t *testing.T) {
	t.Setenv("FP_JWT_SECRET", "")
	t.Setenv("FP_RSA_PUBLIC_KEY_PEM", "")
	t.Setenv("FP_RSA_PUBLIC_KEY_FILE", "")
	t.Setenv("FP_JWKS_URL", "https://issuer.example/.well-known/jwks.json")

	cfg, err := Load()
	assert.NoError(t, err)
	assert.NotNil(t, cfg)
	assert.Equal(t, "https://issuer.example/.well-known/jwks.json", cfg.JWKSURL)
}

func TestLoad_RejectsInsecureProductionDataPlanes(t *testing.T) {
	t.Setenv("FP_JWT_SECRET", "dummy-secret-value-for-testing-purposes-only")
	t.Setenv("FP_ENVIRONMENT", "production")
	t.Setenv("FP_MINIO_SECURE", "true")
	t.Setenv("FP_MINIO_ACCESS_KEY", "release-access-key")
	t.Setenv("FP_MINIO_SECRET_KEY", "release-secret-key")
	t.Setenv("FP_TEMPORAL_TLS_DISABLED", "false")
	t.Setenv("FP_OTLP_INSECURE", "false")
	t.Setenv("FP_PROCESSING_CAPABILITY_SECRET", validProcessingCapabilitySecret)
	t.Setenv("FP_GRPC_TLS_CERT_FILE", "/run/secrets/internal-grpc-mtls/tls.crt")
	t.Setenv("FP_GRPC_TLS_KEY_FILE", "/run/secrets/internal-grpc-mtls/tls.key")
	t.Setenv("FP_GRPC_CLIENT_CA_FILE", "/run/secrets/internal-grpc-mtls/ca.crt")
	t.Setenv("FP_GRPC_ALLOWED_CLIENT_URIS", "spiffe://university.ecosystem/ns/university-ecosystem/sa/gateway,spiffe://university.ecosystem/ns/university-ecosystem/sa/file-processor-probe")
	secureCfg, err := Load()
	assert.NoError(t, err)
	assert.Equal(t, "production", secureCfg.Environment)
	assert.True(t, secureCfg.MinioSecure)
	assert.False(t, secureCfg.TemporalTLSDisabled)

	t.Run("MinIO", func(t *testing.T) {
		t.Setenv("FP_MINIO_SECURE", "false")
		_, err := Load()
		assert.ErrorContains(t, err, "FP_MINIO_SECURE=true")
	})

	t.Run("MinIO development credentials", func(t *testing.T) {
		for _, variable := range []string{"FP_MINIO_ACCESS_KEY", "FP_MINIO_SECRET_KEY"} {
			t.Run(variable, func(t *testing.T) {
				t.Setenv(variable, "minioadmin")
				_, err := Load()
				assert.ErrorContains(t, err, "must not use the development default")
			})
		}
		t.Run("unset falls back to the default and is rejected", func(t *testing.T) {
			t.Setenv("FP_MINIO_ACCESS_KEY", "")
			t.Setenv("FP_MINIO_SECRET_KEY", "")
			_, err := Load()
			assert.ErrorContains(t, err, "FP_MINIO_ACCESS_KEY and FP_MINIO_SECRET_KEY are required")
		})
	})

	t.Run("Temporal", func(t *testing.T) {
		t.Setenv("FP_TEMPORAL_TLS_DISABLED", "true")
		_, err := Load()
		assert.ErrorContains(t, err, "FP_TEMPORAL_TLS_DISABLED=false")
	})

	t.Run("OTLP", func(t *testing.T) {
		t.Setenv("FP_OTLP_INSECURE", "true")
		_, err := Load()
		assert.ErrorContains(t, err, "FP_OTLP_INSECURE=false")
	})

	t.Run("processing capability", func(t *testing.T) {
		t.Setenv("FP_PROCESSING_CAPABILITY_SECRET", "")
		_, err := Load()
		assert.ErrorContains(t, err, "FP_PROCESSING_CAPABILITY_SECRET")
	})
}

func TestValidateProcessingCapabilitySecretRejectsPredictableValues(t *testing.T) {
	for name, value := range map[string]string{
		"short":          "too-short",
		"single byte":    strings.Repeat("a", 32),
		"repeated block": strings.Repeat("abcd", 8),
		"placeholder":    "file-processing-capability-secret-012345",
	} {
		t.Run(name, func(t *testing.T) {
			err := validateProcessingCapabilitySecret(value)
			assert.ErrorContains(t, err, "FP_PROCESSING_CAPABILITY_SECRET")
			assert.NotContains(t, err.Error(), value)
		})
	}

	assert.NoError(t, validateProcessingCapabilitySecret(validProcessingCapabilitySecret))
}

func TestValidateConfigRejectsUnknownEnvironment(t *testing.T) {
	cfg := &Config{
		MinioAccessKey: "access",
		MinioSecretKey: "secret",
		JWTSecret:      "jwt-secret",
		Environment:    "qa",
	}

	err := validateConfig(cfg)
	assert.EqualError(t, err, "FP_ENVIRONMENT must be one of: development, test, testing, staging, production")
}

func TestLoad_RSAPublicKeySetOnly(t *testing.T) {
	t.Setenv("FP_JWT_SECRET", "")
	t.Setenv("FP_RSA_PUBLIC_KEY_PEM", "dummy-rsa-key-pem")
	cfg, err := Load()
	assert.NoError(t, err)
	assert.NotNil(t, cfg)
	assert.Equal(t, "dummy-rsa-key-pem", cfg.RSAPublicKeyPEM)
	assert.Empty(t, cfg.JWTSecret)
}

func TestLoad_RSAPublicKeyFileSetOnly(t *testing.T) {
	t.Setenv("FP_JWT_SECRET", "")
	t.Setenv("FP_RSA_PUBLIC_KEY_PEM", "")
	t.Setenv("FP_RSA_PUBLIC_KEY_FILE", "/run/secrets/jwt_rs256.pub.pem")

	cfg, err := Load()
	assert.NoError(t, err)
	assert.NotNil(t, cfg)
	assert.Equal(t, "/run/secrets/jwt_rs256.pub.pem", cfg.RSAPublicKeyFile)
}

func TestLoad_BindEnvErrorIsReturned(t *testing.T) {
	oldBindEnv := bindEnvFunc
	t.Cleanup(func() { bindEnvFunc = oldBindEnv })
	bindEnvFunc = func(...string) error {
		return errors.New("synthetic bind failure")
	}

	_, err := Load()
	assert.ErrorContains(t, err, "failed to bind env")
	assert.ErrorContains(t, err, "synthetic bind failure")
}

func TestLoad_UnmarshalErrorIsReturned(t *testing.T) {
	oldUnmarshal := unmarshalConfigFunc
	t.Cleanup(func() { unmarshalConfigFunc = oldUnmarshal })
	unmarshalConfigFunc = func(any) error {
		return errors.New("synthetic unmarshal failure")
	}

	_, err := Load()
	assert.EqualError(t, err, "synthetic unmarshal failure")
}

func TestLoad_ReleaseWithoutSPIFFERequiresConventionalMTLSFiles(t *testing.T) {
	required := map[string]string{
		"FP_GRPC_TLS_CERT_FILE":       "FP_GRPC_TLS_CERT_FILE",
		"FP_GRPC_TLS_KEY_FILE":        "FP_GRPC_TLS_KEY_FILE",
		"FP_GRPC_CLIENT_CA_FILE":      "FP_GRPC_CLIENT_CA_FILE",
		"FP_GRPC_ALLOWED_CLIENT_URIS": "FP_GRPC_ALLOWED_CLIENT_URIS",
	}
	for missing, expected := range required {
		t.Run(missing, func(t *testing.T) {
			t.Setenv("FP_JWT_SECRET", "dummy-secret-value-for-testing-purposes-only")
			t.Setenv("FP_ENVIRONMENT", "staging")
			t.Setenv("FP_MINIO_SECURE", "true")
			t.Setenv("FP_MINIO_ACCESS_KEY", "release-access-key")
			t.Setenv("FP_MINIO_SECRET_KEY", "release-secret-key")
			t.Setenv("FP_TEMPORAL_TLS_DISABLED", "false")
			t.Setenv("FP_OTLP_INSECURE", "false")
			t.Setenv("FP_PROCESSING_CAPABILITY_SECRET", validProcessingCapabilitySecret)
			for name := range required {
				t.Setenv(name, "/run/secrets/internal-grpc-mtls/value")
			}
			t.Setenv(missing, "")

			cfg, err := Load()

			assert.Nil(t, cfg)
			assert.ErrorContains(t, err, expected)
		})
	}
}

func TestValidateReleaseConfig_RequiresConventionalMTLSFiles(t *testing.T) {
	cfg := &Config{
		MinioAccessKey:             "release-access-key",
		MinioSecretKey:             "release-secret-key",
		MinioSecure:                true,
		TemporalTLSDisabled:        false,
		OTLPInsecure:               false,
		ProcessingCapabilitySecret: validProcessingCapabilitySecret,
	}

	assert.ErrorContains(t, validateReleaseConfig(cfg, "staging"), "FP_GRPC_TLS_CERT_FILE")
}

func TestLoad_ReleaseValidatesAllowedClientURIs(t *testing.T) {
	setSecureRelease := func(t *testing.T, allowed string) {
		t.Helper()
		t.Setenv("FP_JWT_SECRET", "dummy-secret-value-for-testing-purposes-only")
		t.Setenv("FP_ENVIRONMENT", "staging")
		t.Setenv("FP_MINIO_SECURE", "true")
		t.Setenv("FP_MINIO_ACCESS_KEY", "release-access-key")
		t.Setenv("FP_MINIO_SECRET_KEY", "release-secret-key")
		t.Setenv("FP_TEMPORAL_TLS_DISABLED", "false")
		t.Setenv("FP_OTLP_INSECURE", "false")
		t.Setenv("FP_PROCESSING_CAPABILITY_SECRET", validProcessingCapabilitySecret)
		t.Setenv("FP_GRPC_TLS_CERT_FILE", "/run/secrets/internal-grpc-mtls-server/tls.crt")
		t.Setenv("FP_GRPC_TLS_KEY_FILE", "/run/secrets/internal-grpc-mtls-server/tls.key")
		t.Setenv("FP_GRPC_CLIENT_CA_FILE", "/run/secrets/internal-grpc-mtls-server/ca.crt")
		t.Setenv("FP_GRPC_ALLOWED_CLIENT_URIS", allowed)
	}

	t.Run("accepts exact absolute URI SAN allowlist", func(t *testing.T) {
		setSecureRelease(t, "spiffe://university.ecosystem/ns/university-ecosystem/sa/gateway,spiffe://university.ecosystem/ns/university-ecosystem/sa/file-processor-probe")
		cfg, err := Load()
		assert.NoError(t, err)
		assert.Equal(t, []string{
			"spiffe://university.ecosystem/ns/university-ecosystem/sa/gateway",
			"spiffe://university.ecosystem/ns/university-ecosystem/sa/file-processor-probe",
		}, cfg.GRPCAllowedClientURIs)
	})

	for name, value := range map[string]string{
		"relative":       "gateway",
		"missing host":   "spiffe:///ns/university-ecosystem/sa/gateway",
		"query alias":    "spiffe://university.ecosystem/ns/university-ecosystem/sa/gateway?alias=true",
		"fragment alias": "spiffe://university.ecosystem/ns/university-ecosystem/sa/gateway#alias",
		"whitespace":     " spiffe://university.ecosystem/ns/university-ecosystem/sa/gateway",
		"wrong scheme":   "https://university.ecosystem/ns/university-ecosystem/sa/gateway",
		"scheme case":    "SPIFFE://university.ecosystem/ns/university-ecosystem/sa/gateway",
		"host case":      "spiffe://UNIVERSITY.ecosystem/ns/university-ecosystem/sa/gateway",
		"port alias":     "spiffe://university.ecosystem:443/ns/university-ecosystem/sa/gateway",
		"dot segment":    "spiffe://university.ecosystem/ns/university-ecosystem/sa/../sa/gateway",
		"percent escape": "spiffe://university.ecosystem/ns/university-ecosystem/sa/gate%77ay",
		"long domain":    "spiffe://" + strings.Repeat("a", 254) + "/ns/gateway",
		"empty label":    "spiffe://university..ecosystem/ns/gateway",
		"invalid label":  "spiffe://university_ecosystem/ns/gateway",
		"duplicate":      "spiffe://university.ecosystem/ns/university-ecosystem/sa/gateway,spiffe://university.ecosystem/ns/university-ecosystem/sa/gateway",
	} {
		t.Run(name, func(t *testing.T) {
			setSecureRelease(t, value)
			cfg, err := Load()
			assert.Nil(t, cfg)
			assert.ErrorContains(t, err, "FP_GRPC_ALLOWED_CLIENT_URIS")
		})
	}
}

func TestLoad_DevelopmentAllowsPlaintextGRPCWithoutMTLSFiles(t *testing.T) {
	t.Setenv("FP_JWT_SECRET", "dummy-secret-value-for-testing-purposes-only")
	t.Setenv("FP_ENVIRONMENT", "development")
	for _, name := range []string{
		"FP_GRPC_TLS_CERT_FILE", "FP_GRPC_TLS_KEY_FILE", "FP_GRPC_CLIENT_CA_FILE",
	} {
		t.Setenv(name, "")
	}

	cfg, err := Load()

	assert.NoError(t, err)
	assert.NotNil(t, cfg)
}
