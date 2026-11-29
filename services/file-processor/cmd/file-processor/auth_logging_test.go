package main

import (
	"bytes"
	"crypto/rand"
	"crypto/rsa"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/golang-jwt/jwt/v5"
	"github.com/stretchr/testify/require"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

func TestFileProcessorHTTPAuthLogsOnlySafeDiagnostics(t *testing.T) {
	key := make([]byte, 32)
	_, err := rand.Read(key)
	require.NoError(t, err)
	const driverDetail = "synthetic Redis endpoint detail"
	var rsaPublicKey rsa.PublicKey // The pre-check tests whether this is configured.
	token := signedToken(t, jwt.SigningMethodHS256, key, validAuthClaims("test-user", "test-session"))
	options := jwtAuthOptions{
		RequireRevocation: true,
		Revocations:       &revocationCheckerStub{err: errors.New(driverDetail)},
	}
	cases := []struct {
		name       string
		header     string
		publicKey  *rsa.PublicKey
		statusCode int
		message    string
	}{
		{"missing_header", "", nil, http.StatusUnauthorized, "GraphQL HTTP request missing or malformed Authorization header"},
		{"unexpected_algorithm", "Bearer " + token, &rsaPublicKey, http.StatusUnauthorized, "GraphQL HTTP JWT algorithm downgrade attempt rejected"},
		{"revocation_check", "Bearer " + token, nil, http.StatusServiceUnavailable, "GraphQL HTTP JWT validation failed"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var output bytes.Buffer
			logger := slog.New(slog.NewJSONHandler(&output, nil))
			request := httptest.NewRequestWithContext(t.Context(), http.MethodPost, "/graphql", nil)
			request.RemoteAddr = "192.0.2.41:44000"
			request.Header.Set("Authorization", tc.header)
			response := httptest.NewRecorder()
			next := http.HandlerFunc(func(http.ResponseWriter, *http.Request) { t.Fatal("invalid request reached GraphQL") })
			httpJWTMiddlewareWithOptions(string(key), tc.publicKey, logger, options, next).ServeHTTP(response, request)
			require.Equal(t, tc.statusCode, response.Code)
			require.NotContains(t, output.String(), request.RemoteAddr)
			require.NotContains(t, output.String(), driverDetail)
			require.NotContains(t, output.String(), token)
			var event map[string]any
			require.NoError(t, json.Unmarshal(output.Bytes(), &event))
			require.Equal(t, tc.message, event["msg"])
			require.Equal(t, "WARN", event["level"])
			require.NotContains(t, event, "remote")
			require.NotContains(t, event, "err")
			require.NotContains(t, event, "alg")
			if tc.name == "unexpected_algorithm" {
				require.Equal(t, "jwt_alg_downgrade", event["event"])
			}
			if tc.name == "revocation_check" {
				require.NotEmpty(t, event["error_type"])
			}
		})
	}
}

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
