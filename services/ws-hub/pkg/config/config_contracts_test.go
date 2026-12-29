package config

import (
	"testing"

	"github.com/stretchr/testify/require"
)

func TestLoadConfigSendBufferSizeBoundaryAndErrorMessage(t *testing.T) {
	t.Setenv("WS_SEND_BUFFER_SIZE", "1")
	cfg, err := LoadConfig()
	require.NoError(t, err)
	require.NotNil(t, cfg)
	require.Equal(t, 1, cfg.SendBufferSize)

	for _, value := range []string{"0", "-1"} {
		t.Run("value="+value, func(t *testing.T) {
			t.Setenv("WS_SEND_BUFFER_SIZE", value)

			cfg, err := LoadConfig()

			require.Nil(t, cfg)
			require.EqualError(t, err, "WS_SEND_BUFFER_SIZE must be greater than zero")
		})
	}
}

func TestLoadConfigMaxConnectionsPerUserZeroMeansUnlimited(t *testing.T) {
	t.Setenv("WS_HUB_MAX_CONNECTIONS_PER_USER", "0")

	cfg, err := LoadConfig()

	require.NoError(t, err)
	require.NotNil(t, cfg)
	require.Equal(t, 0, cfg.MaxConnectionsPerUser)
}
