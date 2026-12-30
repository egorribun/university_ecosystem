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
	t.Setenv("TEMPORAL_API_KEY_FILE", "/wrong/temporal.key")

	cfg, err := Load()
	require.NoError(t, err)
	assert.Equal(t, "/run/secrets/temporal.key", cfg.TemporalAPIKeyFile)
}

func TestLoad_IgnoresUnprefixedEnvironmentVariables(t *testing.T) {
	for _, key := range []string{
		"FP_GRPC_PORT",
		"FP_METRICS_PORT",
		"FP_TEMPORAL_API_KEY_FILE",
		"FP_JWT_SECRET",
		"FP_MINIO_ACCESS_KEY",
	} {
		clearFPSecretFileEnv(t, key)
	}
	t.Setenv("FP_ENVIRONMENT", "development")
	t.Setenv("FP_RSA_PUBLIC_KEY_FILE", "/run/secrets/jwt_rs256.pub.pem")
	t.Setenv("GRPC_PORT", "19999")
	t.Setenv("METRICS_PORT", "19998")
	t.Setenv("TEMPORAL_API_KEY_FILE", "/wrong/temporal.key")
	t.Setenv("JWT_SECRET", "ignored-unprefixed-value")
	t.Setenv("MINIO_ACCESS_KEY", "wrong-access-key")

	cfg, err := Load()
	require.NoError(t, err)
	assert.Equal(t, "50051", cfg.GRPCPort)
	assert.Equal(t, "8080", cfg.MetricsPort)
	assert.Empty(t, cfg.TemporalAPIKeyFile)
	assert.Empty(t, cfg.JWTSecret)
	assert.Equal(t, "minioadmin", cfg.MinioAccessKey)
}

func TestLoad_BindEnvErrorNamesFailingKey(t *testing.T) {
	oldBindEnv := bindEnvFunc
	t.Cleanup(func() { bindEnvFunc = oldBindEnv })
	sentinel := errors.New("synthetic bind error")
	bindEnvFunc = func(input ...string) error {
		if len(input) > 0 && input[0] == "otlp_endpoint" {
			return sentinel
		}
		return nil
	}

	_, err := Load()
	require.ErrorIs(t, err, sentinel)
	assert.ErrorContains(t, err, "failed to bind env otlp_endpoint")
}
