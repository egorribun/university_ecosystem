package main

import (
	"bytes"
	"crypto/rand"
	"encoding/json"
	"errors"
	"log/slog"
	"testing"

	"github.com/golang-jwt/jwt/v5"
	"github.com/stretchr/testify/require"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

func TestFileProcessorGRPCAuthLogOmitsRevocationDetails(t *testing.T) {
	key := make([]byte, 32)
	_, err := rand.Read(key)
	require.NoError(t, err)
	const driverDetail = "synthetic revocation store detail"
	options := jwtAuthOptions{
		RequireRevocation: true,
		Revocations:       &revocationCheckerStub{err: errors.New(driverDetail)},
	}
	var output bytes.Buffer
	logger := slog.New(slog.NewJSONHandler(&output, nil))
	token := signedToken(t, jwt.SigningMethodHS256, key, validAuthClaims("test-user", "test-session"))
	_, err = authFuncWithOptions(string(key), nil, logger, options)(metadataCtx(token))
	require.Equal(t, codes.Unavailable, status.Code(err))
	require.NotContains(t, output.String(), driverDetail)
	require.NotContains(t, output.String(), token)
	var event map[string]any
	require.NoError(t, json.Unmarshal(output.Bytes(), &event))
	require.Equal(t, "gRPC auth failed", event["msg"])
	require.Equal(t, "WARN", event["level"])
	require.NotContains(t, event, "err")
	require.NotEmpty(t, event["error_type"])
}
