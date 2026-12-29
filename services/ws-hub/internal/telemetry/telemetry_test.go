package telemetry

import (
	"context"
	"testing"

	"github.com/stretchr/testify/require"
	"github.com/university-ecosystem/ws-hub/pkg/config"
)

func TestInitTracer(t *testing.T) {
	ctx := context.Background()
	cfg := &config.Config{
		Environment: "test",
	}

	tp, err := InitTracer(ctx, cfg)
	require.NoError(t, err)
	require.NotNil(t, tp)
	t.Cleanup(func() {
		_ = tp.Shutdown(ctx) //nolint:errcheck // test cleanup
	})
}
