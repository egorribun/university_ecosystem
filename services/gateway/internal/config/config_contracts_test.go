package config

import (
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestLoad_FileProcessingEnabledWhitespaceDefaultsToEnabled(t *testing.T) {
	t.Setenv("JWT_SECRET", "required-secret")
	t.Setenv("VITE_ENVIRONMENT", "development")
	t.Setenv("FILE_PROCESSING_ENABLED", "   ")

	cfg, err := Load()
	require.NoError(t, err)
	assert.False(t, cfg.FileProcessingDisabled)
}

func TestLoad_FileProcessingEnabledErrorQuotesTrimmedValue(t *testing.T) {
	t.Setenv("JWT_SECRET", "required-secret")
	t.Setenv("VITE_ENVIRONMENT", "development")
	t.Setenv("FILE_PROCESSING_ENABLED", " flase ")

	cfg, err := Load()
	assert.Nil(t, cfg)
	assert.EqualError(t, err, `FILE_PROCESSING_ENABLED must be a boolean, got "flase"`)
}
