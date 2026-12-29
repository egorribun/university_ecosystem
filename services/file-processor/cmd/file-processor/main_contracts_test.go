package main

import (
	"context"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"github.com/university-ecosystem/file-processor/internal/config"
)

func TestSetupGRPCServer_DoesNotRegisterServerReflection(t *testing.T) {
	server, err := setupGRPCServer(
		context.Background(),
		&config.Config{JWTSecret: "contract-test-secret"},
		nil,
		nil,
		discardLogger(),
	)
	require.NoError(t, err)
	t.Cleanup(server.Stop)

	info := server.GetServiceInfo()
	assert.Contains(t, info, "file_processor.v1.FileProcessingService")
	assert.Contains(t, info, "grpc.health.v1.Health")
	assert.NotContains(t, info, "grpc.reflection.v1.ServerReflection")
	assert.NotContains(t, info, "grpc.reflection.v1alpha.ServerReflection")
}
