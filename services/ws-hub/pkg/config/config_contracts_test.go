package config

import (
	"testing"

	"github.com/stretchr/testify/require"
)

func TestLoadConfigSendBufferSizeAllowsOne(t *testing.T) {
	t.Setenv("WS_SEND_BUFFER_SIZE", "1")
	cfg, err := LoadConfig()
	require.NoError(t, err)
	require.NotNil(t, cfg)
	require.Equal(t, 1, cfg.SendBufferSize)
}

func TestLoadConfigMaxConnectionsPerUserZeroMeansUnlimited(t *testing.T) {
	t.Setenv("WS_HUB_MAX_CONNECTIONS_PER_USER", "0")

	cfg, err := LoadConfig()

	require.NoError(t, err)
	require.NotNil(t, cfg)
	require.Equal(t, 0, cfg.MaxConnectionsPerUser)
}
