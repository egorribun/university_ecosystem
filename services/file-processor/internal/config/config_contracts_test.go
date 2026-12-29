package config

import (
	"errors"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestLoad_BindsOptionalDefaultsFreeKeysWithFPPrefixOnly(t *testing.T) {
	t.Setenv("FP_ENVIRONMENT", "development")
	t.Setenv("FP_JWT_SECRET", "contract-jwt-value")
	t.Setenv("FP_TEMPORAL_API_KEY_FILE", "/run/secrets/temporal.key")
	t.Setenv("FP_SENTRY_DSN", "https://public@example.invalid/1")
	t.Setenv("TEMPORAL_API_KEY_FILE", "/wrong/temporal.key")
	t.Setenv("SENTRY_DSN", "https://wrong@example.invalid/2")

	cfg, err := Load()
	require.NoError(t, err)
	assert.Equal(t, "/run/secrets/temporal.key", cfg.TemporalAPIKeyFile)
	assert.Equal(t, "https://public@example.invalid/1", cfg.SentryDSN)
}

func TestLoad_IgnoresUnprefixedEnvironmentVariables(t *testing.T) {
	for _, key := range []string{
		"FP_GRPC_PORT",
		"FP_METRICS_PORT",
		"FP_TEMPORAL_API_KEY_FILE",
		"FP_SENTRY_DSN",
		"FP_JWT_SECRET",
		"FP_MINIO_ACCESS_KEY",
	} {
		clearFPSecretFileEnv(t, key)
	}
	t.Setenv("FP_ENVIRONMENT", "development")
	t.Setenv("FP_RSA_PUBLIC_KEY_PEM", "test-rsa-pem")
	t.Setenv("GRPC_PORT", "19999")
	t.Setenv("METRICS_PORT", "19998")
	t.Setenv("TEMPORAL_API_KEY_FILE", "/wrong/temporal.key")
	t.Setenv("SENTRY_DSN", "https://wrong@example.invalid/1")
	t.Setenv("JWT_SECRET", "ignored-unprefixed-value")
	t.Setenv("MINIO_ACCESS_KEY", "wrong-access-key")

	cfg, err := Load()
	require.NoError(t, err)
	assert.Equal(t, "50051", cfg.GRPCPort)
	assert.Equal(t, "8080", cfg.MetricsPort)
	assert.Empty(t, cfg.TemporalAPIKeyFile)
	assert.Empty(t, cfg.SentryDSN)
	assert.Empty(t, cfg.JWTSecret)
	assert.Equal(t, "minioadmin", cfg.MinioAccessKey)
}

func TestLoad_BindEnvErrorNamesFailingKey(t *testing.T) {
	oldBindEnv := bindEnvFunc
	t.Cleanup(func() { bindEnvFunc = oldBindEnv })
	sentinel := errors.New("synthetic bind error")
	bindEnvFunc = func(input ...string) error {
		if len(input) > 0 && input[0] == "sentry_dsn" {
			return sentinel
		}
		return nil
	}

	_, err := Load()
	require.ErrorIs(t, err, sentinel)
	assert.ErrorContains(t, err, "failed to bind env sentry_dsn")
}
