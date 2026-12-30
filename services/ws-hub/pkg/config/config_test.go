package config

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/require"
)

func TestLoadConfig_DefaultsAndOverrides(t *testing.T) {
	// Use t.Setenv (Go 1.17+) for auto-restore at test end (the errcheck
	// configuration in .golangci.yml also flags blank-assigned os.Setenv
	// errors). t.Setenv saves the original value (or unset
	// state) before setting, and restores it via t.Cleanup automatically.
	//
	// For env vars that we want to start UNSET (not preserved), we still need
	// to clear them; use `t.Setenv` with empty string then `os.Unsetenv` via
	// `require.NoError`. The test still verifies defaults (section 1) so a
	// non-empty value bleeding from the developer's shell would be caught.
	envVars := []string{
		"WS_HUB_PORT", "NATS_URL", "NATS_USER", "NATS_PASSWORD", "NATS_AUTH_TOKEN",
		"VITE_ENVIRONMENT",
		"ALLOWED_ORIGINS", "TRUSTED_PROXIES", "BACKEND_INTERNAL_URL",
		"JWKS_URL", "WS_SEND_BUFFER_SIZE", "WS_BROADCAST_BUFFER_SIZE",
		"WS_BROADCAST_WORKERS", "WS_HUB_INTERNAL_SECRET", "INTERNAL_AUTH_TOKEN", "WS_HUB_MAX_CLIENTS",
		"WS_HUB_MAX_CONNECTIONS_PER_USER",
		"WS_CLIENT_MSG_RATE_LIMIT", "WS_CLIENT_MSG_BURST",
		"WS_REVOCATION_REPLAY_WINDOW_SECONDS",
		"REDIS_URL", "REDIS_PASSWORD", "REDIS_DB", "WS_HUB_METRICS_ADDR",
		"WS_UPGRADE_RATE_PER_MINUTE",
	}
	// Clear env at test start (each Unsetenv is benign if var already unset).
	for _, env := range envVars {
		require.NoError(t, os.Unsetenv(env))
	}

	// 1. Test defaults
	cfg, err := LoadConfig()
	require.NoError(t, err)
	require.Equal(t, "8081", cfg.Port)
	// metrics are scrape-only and bind to loopback unless the
	// deployment explicitly opts in to a pod-network listener.
	require.Equal(t, "127.0.0.1:9108", cfg.MetricsAddr)
	require.Equal(t, "nats://nats:4222", cfg.NatsURL)
	require.Equal(t, "", cfg.NatsUser)
	require.Equal(t, "", cfg.NatsPassword)
	require.Equal(t, "", cfg.NatsAuthToken)
	require.Equal(t, "development", cfg.Environment)
	require.Equal(t, []string{"http://localhost", "http://localhost:80", "http://localhost:3000", "http://localhost:5173"}, cfg.AllowedOrigins)
	require.Contains(t, cfg.TrustedProxiesSet, "127.0.0.1")
	require.Contains(t, cfg.TrustedProxiesSet, "::1")
	require.Empty(t, cfg.TrustedCIDRs)
	require.Equal(t, "http://backend:8000", cfg.BackendURL)
	require.Equal(t, "http://backend:8000/.well-known/jwks.json", cfg.JWKSURL)
	require.Empty(t, cfg.InternalAuthToken)
	require.Equal(t, 256, cfg.SendBufferSize)
	require.Equal(t, 4096, cfg.BroadcastBufferSize)
	require.Equal(t, "", cfg.InternalSecret)
	require.Equal(t, 10000, cfg.MaxClients)
	require.Equal(t, 20, DefaultMaxConnectionsPerUser)
	require.Equal(t, DefaultMaxConnectionsPerUser, cfg.MaxConnectionsPerUser)
	require.Equal(t, 120, cfg.WSUpgradeRatePerMinute)
	require.Equal(t, 10.0, cfg.ClientMsgRateLimit)
	require.Equal(t, 20, cfg.ClientMsgRateBurst)
	require.Equal(t, 3600, cfg.RevocationReplayWindowSeconds)
	require.Equal(t, "redis:6379", cfg.RedisURL)
	require.Equal(t, "", cfg.RedisPassword)
	require.Equal(t, 0, cfg.RedisDB)

	// 2. Test overrides and CIDR parsing (t.Setenv auto-restores at cleanup)
	t.Setenv("WS_HUB_PORT", "9090")
	t.Setenv("NATS_URL", "nats://localhost:4222")
	t.Setenv("NATS_USER", "testuser")
	t.Setenv("NATS_PASSWORD", "testpass")
	t.Setenv("NATS_AUTH_TOKEN", "testtoken")
	t.Setenv("VITE_ENVIRONMENT", "production")
	t.Setenv("ALLOWED_ORIGINS", "https://app.example.com")
	t.Setenv("TRUSTED_PROXIES", "10.0.0.1, 192.168.1.0/24, invalid-cidr/abc")
	t.Setenv("BACKEND_INTERNAL_URL", "http://backend-prod:8000")
	t.Setenv("JWKS_URL", "http://backend-prod:8000/jwks")
	t.Setenv("WS_SEND_BUFFER_SIZE", "512")
	t.Setenv("WS_BROADCAST_BUFFER_SIZE", "8192")
	t.Setenv("WS_BROADCAST_WORKERS", "6")
	t.Setenv("WS_HUB_INTERNAL_SECRET", "supersecret")
	t.Setenv("INTERNAL_AUTH_TOKEN", "unit-test-internal-token")
	t.Setenv("WS_HUB_MAX_CLIENTS", "500")
	t.Setenv("WS_HUB_MAX_CONNECTIONS_PER_USER", "7")
	t.Setenv("WS_CLIENT_MSG_RATE_LIMIT", "25.5")
	t.Setenv("WS_CLIENT_MSG_BURST", "50")
	t.Setenv("WS_REVOCATION_REPLAY_WINDOW_SECONDS", "120")
	t.Setenv("REDIS_URL", "redis-prod:6379")
	t.Setenv("REDIS_PASSWORD", "redissecret")
	t.Setenv("REDIS_DB", "2")

	cfg, err = LoadConfig()
	require.NoError(t, err)
	require.Equal(t, "9090", cfg.Port)
	require.Equal(t, "nats://localhost:4222", cfg.NatsURL)
	require.Equal(t, "testuser", cfg.NatsUser)
	require.Equal(t, "testpass", cfg.NatsPassword)
	require.Equal(t, "testtoken", cfg.NatsAuthToken)
	require.Equal(t, "production", cfg.Environment)
	require.Equal(t, []string{"https://app.example.com"}, cfg.AllowedOrigins)
	require.Contains(t, cfg.TrustedProxiesSet, "10.0.0.1")
	require.Len(t, cfg.TrustedCIDRs, 1)
	require.Equal(t, "192.168.1.0/24", cfg.TrustedCIDRs[0].String())
	require.Equal(t, "http://backend-prod:8000", cfg.BackendURL)
	require.Equal(t, "http://backend-prod:8000/jwks", cfg.JWKSURL)
	require.Equal(t, 512, cfg.SendBufferSize)
	require.Equal(t, 8192, cfg.BroadcastBufferSize)
	require.Equal(t, 6, cfg.BroadcastWorkers)
	require.Equal(t, "supersecret", cfg.InternalSecret)
	require.Equal(t, "unit-test-internal-token", cfg.InternalAuthToken)
	require.Equal(t, 500, cfg.MaxClients)
	require.Equal(t, 7, cfg.MaxConnectionsPerUser)
	require.Equal(t, 25.5, cfg.ClientMsgRateLimit)
	require.Equal(t, 50, cfg.ClientMsgRateBurst)
	require.Equal(t, 120, cfg.RevocationReplayWindowSeconds)
	require.Equal(t, "redis-prod:6379", cfg.RedisURL)
	require.Equal(t, "redissecret", cfg.RedisPassword)
	require.Equal(t, 2, cfg.RedisDB)

	// 3. Test invalid float, int, and bool inputs to verify fallback to default
	t.Setenv("WS_SEND_BUFFER_SIZE", "invalid-int")
	t.Setenv("WS_BROADCAST_BUFFER_SIZE", "invalid-int")
	t.Setenv("WS_BROADCAST_WORKERS", "invalid-int")
	t.Setenv("WS_HUB_MAX_CLIENTS", "invalid-int")
	t.Setenv("WS_HUB_MAX_CONNECTIONS_PER_USER", "invalid-int")
	t.Setenv("WS_CLIENT_MSG_RATE_LIMIT", "invalid-float")
	t.Setenv("WS_CLIENT_MSG_BURST", "invalid-int")
	t.Setenv("WS_REVOCATION_REPLAY_WINDOW_SECONDS", "invalid-int")
	t.Setenv("REDIS_DB", "invalid-int")
	t.Setenv("ENABLE_JETSTREAM", "invalid-bool")

	cfg, err = LoadConfig()
	require.NoError(t, err)
	require.Equal(t, 256, cfg.SendBufferSize)
	require.Equal(t, 4096, cfg.BroadcastBufferSize)
	require.Equal(t, 10000, cfg.MaxClients)
	require.Equal(t, 20, DefaultMaxConnectionsPerUser)
	require.Equal(t, DefaultMaxConnectionsPerUser, cfg.MaxConnectionsPerUser)
	require.Equal(t, 120, cfg.WSUpgradeRatePerMinute)
	require.Equal(t, 10.0, cfg.ClientMsgRateLimit)
	require.Equal(t, 20, cfg.ClientMsgRateBurst)
	require.Equal(t, 3600, cfg.RevocationReplayWindowSeconds)
	require.Equal(t, 0, cfg.RedisDB)
	require.True(t, cfg.EnableJetStream)

	t.Setenv("ENABLE_JETSTREAM", "false")
	cfg, err = LoadConfig()
	require.NoError(t, err)
	require.False(t, cfg.EnableJetStream)
}

// The hub verifies no token, so it opens no JWT secret: a deployment that still
// names one, even a file that does not exist, starts.
func TestLoadConfigNeedsNoJWTSecret(t *testing.T) {
	missing := filepath.Join(t.TempDir(), "missing-secret")
	t.Setenv("JWT_SECRETS_FILE", missing)
	t.Setenv("JWT_SECRET_FILE", missing)

	cfg, err := LoadConfig()

	require.NoError(t, err)
	require.NotNil(t, cfg)
}

func TestLoadConfigReadsTheUpgradeRateOverride(t *testing.T) {
	t.Setenv("WS_UPGRADE_RATE_PER_MINUTE", "600")
	cfg, err := LoadConfig()
	require.NoError(t, err)
	require.Equal(t, 600, cfg.WSUpgradeRatePerMinute)
}

func TestLoadConfig_RejectsNonPositiveSendBufferSize(t *testing.T) {
	for _, value := range []string{"0", "-1"} {
		t.Run("value="+value, func(t *testing.T) {
			t.Setenv("WS_SEND_BUFFER_SIZE", value)

			cfg, err := LoadConfig()

			require.Nil(t, cfg)
			require.EqualError(t, err, "WS_SEND_BUFFER_SIZE must be greater than zero")
		})
	}
}

func TestLoadConfig_RejectsUnknownEnvironment(t *testing.T) {
	for _, value := range []string{"prod", "stage", "   "} {
		t.Run("rejects="+value, func(t *testing.T) {
			t.Setenv("VITE_ENVIRONMENT", value)

			cfg, err := LoadConfig()

			require.Nil(t, cfg)
			require.ErrorContains(t, err, "VITE_ENVIRONMENT")
		})
	}
	for _, value := range []string{"test", "testing"} {
		t.Run("allows="+value, func(t *testing.T) {
			t.Setenv("VITE_ENVIRONMENT", value)

			cfg, err := LoadConfig()

			require.NoError(t, err)
			require.NotNil(t, cfg)
		})
	}
}
