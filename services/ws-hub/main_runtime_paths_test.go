// Runtime listener, transport, and shutdown contracts.
package main

import (
	"errors"
	"io"
	"log/slog"
	"os"
	"testing"

	"github.com/stretchr/testify/assert"
)

func TestWaitForShutdown_AllTerminalBranches(t *testing.T) {
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	t.Run("server error", func(t *testing.T) {
		errCh := make(chan error, 1)
		want := errors.New("tcp failed")
		errCh <- want
		assert.ErrorIs(t, waitForShutdown(make(chan os.Signal), errCh, logger), want)
	})
	t.Run("signal", func(t *testing.T) {
		quit := make(chan os.Signal, 1)
		quit <- os.Interrupt
		assert.NoError(t, waitForShutdown(quit, make(chan error), logger))
	})
}

func TestSetupSignalChannel_UsesInjectedAndOwnsDefault(t *testing.T) {
	injected := make(chan os.Signal, 1)
	got, stop := setupSignalChannel(injected)
	assert.Equal(t, (<-chan os.Signal)(injected), got)
	stop()

	got, stop = setupSignalChannel()
	assert.NotNil(t, got)
	stop()
}
