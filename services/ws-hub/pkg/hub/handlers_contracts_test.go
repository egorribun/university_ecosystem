package hub

import (
	"net/http"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"github.com/university-ecosystem/ws-hub/pkg/config"
)

func TestResolveUpgradeConfig_SendBufferSizeBoundaries(t *testing.T) {
	req, err := http.NewRequestWithContext(t.Context(), http.MethodGet, "/ws", nil)
	require.NoError(t, err)
	req.RemoteAddr = "192.0.2.10:1234"

	cases := []struct {
		name     string
		cfg      *config.Config
		wantSize int
	}{
		{name: "nil config defaults to 256", cfg: nil, wantSize: 256},
		{name: "negative size clamps to 256", cfg: &config.Config{SendBufferSize: -1}, wantSize: 256},
		{name: "zero size clamps to 256", cfg: &config.Config{SendBufferSize: 0}, wantSize: 256},
		{name: "minimum positive size preserved", cfg: &config.Config{SendBufferSize: 1}, wantSize: 1},
		{name: "small positive size preserved", cfg: &config.Config{SendBufferSize: 8}, wantSize: 8},
		{name: "large positive size preserved", cfg: &config.Config{SendBufferSize: 512}, wantSize: 512},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			ip, gotSize := resolveUpgradeConfig(req, tc.cfg)
			assert.Equal(t, "192.0.2.10", ip)
			assert.Equal(t, tc.wantSize, gotSize)
		})
	}
}
